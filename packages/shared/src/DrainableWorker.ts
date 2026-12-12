/**
 * DrainableWorker - A queue-based worker that exposes a `drain()` effect.
 *
 * Wraps a FIFO queue and signals when the queue is empty and every active
 * item has finished processing. This lets tests replace timing-sensitive
 * `Effect.sleep` calls with deterministic `drain()`.
 *
 * The worker outlives a failed item. A failure of one item, including an
 * interruption that was not aimed at the worker itself, is logged and the
 * worker moves on to the next item. Only closing the owning scope stops it.
 *
 * @module DrainableWorker
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface DrainableWorker<A> {
  /**
   * Enqueue a work item and track it for `drain()`.
   *
   * When capacity is set, an offer waits for a free slot. A closed scope
   * interrupts offers that have yet to enqueue.
   */
  readonly enqueue: (item: A) => Effect.Effect<void>;

  /**
   * Resolves when the queue is empty and the worker is idle. Scope closure
   * interrupts the wait if the worker stops with work left.
   */
  readonly drain: Effect.Effect<void>;
}

export interface DrainableWorkerOptions<A = never, E = never, R = never> {
  /**
   * Short fixed label written with the worker's own warnings, for example
   * `"provider-runtime-ingestion"`. It must not contain user content, paths,
   * or identifiers.
   */
  readonly name?: string;
  /**
   * Maximum number of waiting items, as a positive safe integer. This
   * excludes the active batch. Omit for an unbounded queue.
   */
  readonly capacity?: number;
  /**
   * Take a bounded FIFO batch of already queued items. The factory sets up
   * state for this batch. The worker invokes its processor once per item.
   */
  readonly batch?: {
    readonly maxSize: number;
    readonly makeProcessor: (
      items: ReadonlyArray<A>,
    ) => (item: A, index: number) => Effect.Effect<void, E, R>;
  };
}

// Effect 4.0.0-beta.59 can yield after txRetry but before it registers for
// changes. A change in that gap leaves the transaction parked. Limit this
// protection to queue transactions. Waiting and item processing still yield.
const queueTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.tx, Effect.provideService(Scheduler.PreventSchedulerYield, true));

/**
 * Create a drainable worker that processes items from a FIFO queue.
 *
 * Closing the owning scope shuts down the queue and interrupts the worker.
 *
 * @param process - The effect to run for each queued item.
 * @param options - Optional warning label, queue capacity, and batch processor.
 * @returns A `DrainableWorker` with `enqueue` and `drain`.
 */
export const makeDrainableWorker = <A, E, R>(
  process: (item: A) => Effect.Effect<void, E, R>,
  options?: DrainableWorkerOptions<A, E, R>,
): Effect.Effect<DrainableWorker<A>, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const capacity = options?.capacity;
    if (capacity !== undefined && (!Number.isSafeInteger(capacity) || capacity < 1)) {
      return yield* Effect.die(
        new RangeError("Drainable worker capacity must be a positive integer"),
      );
    }
    const queue = yield* capacity === undefined
      ? TxQueue.unbounded<A>()
      : TxQueue.bounded<A>(capacity);
    // Null marks shutdown before all accepted work finished.
    const outstanding = yield* TxRef.make<number | null>(0);
    const name = options?.name ?? "unnamed";

    /**
     * Runs one item and never lets its failure end the worker loop.
     *
     * Why an item failure must not end the loop: the loop is the only
     * consumer of the queue. If it stops, every later item is accepted by
     * `enqueue` and then never processed, and nothing reports it. That
     * happened in production: a query failed with an interrupt-only cause
     * that came from shared state left behind by another, cancelled fiber.
     * The callers rethrow interrupt-only causes because they look like a
     * normal shutdown, so the loop ended with no log line and provider event
     * ingestion stopped until the backend was restarted.
     *
     * Why catching interrupt-only causes here does not block shutdown: when
     * the worker fiber itself is interrupted (its scope is closing), Effect
     * 4.0.0-beta.59 skips failure handlers on the way out (`failCause` in
     * `effect/internal/core.ts` passes over them while the fiber is
     * interruptible and has a pending interruption). This handler therefore
     * runs only for causes that belong to the item, and an interrupt-only
     * cause that reaches it was never aimed at the worker. The test "stops
     * when its scope closes while an item is in progress" pins that behavior.
     *
     * Only item processing is guarded. A failure of `TxQueue.take`, for
     * example after the queue was shut down, still ends the loop, so a closed
     * worker cannot spin.
     */
    const processItem = (run: () => Effect.Effect<void, E, R>): Effect.Effect<void, never, R> =>
      Effect.ensuring(
        Effect.suspend(run),
        TxRef.update(outstanding, (n) => (n === null ? null : n - 1)),
      ).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? // No cause text: an interrupt-only cause carries no detail, and
              // the item itself may hold user content.
              Effect.logWarning(
                "drainable worker item ended with an interruption that was not aimed at the worker; continuing with the next item",
                { worker: name },
              )
            : Effect.logWarning("drainable worker item failed; continuing with the next item", {
                worker: name,
                cause: Cause.pretty(cause),
              }),
        ),
      );

    const batch = options?.batch;
    const takeAndProcess =
      batch && Number.isSafeInteger(batch.maxSize) && batch.maxSize > 1
        ? TxQueue.takeBetween(queue, 1, batch.maxSize).pipe(
            queueTransaction,
            Effect.flatMap((items) => {
              let processInBatch: ReturnType<typeof batch.makeProcessor> | undefined;
              return Effect.forEach(
                items,
                (item, index) =>
                  processItem(() => {
                    processInBatch ??= batch.makeProcessor(items);
                    return processInBatch(item, index);
                  }),
                { discard: true },
              );
            }),
          )
        : TxQueue.take(queue).pipe(
            queueTransaction,
            Effect.tap((item) => processItem(() => process(item))),
          );
    const shutdown = queueTransaction(
      Effect.andThen(
        TxQueue.shutdown(queue),
        TxRef.update(outstanding, (n) => (n === 0 ? 0 : null)),
      ),
    );
    // Close admission before waiting for the processing fiber to stop.
    // One finalizer keeps this order even in a parallel parent scope.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const workerScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) =>
          Effect.ensuring(shutdown, Scope.close(workerScope, exit)),
        );
        yield* takeAndProcess.pipe(Effect.forever, Effect.forkIn(workerScope));
      }),
    );

    const drain: DrainableWorker<A>["drain"] = TxRef.get(outstanding).pipe(
      Effect.flatMap((n) => {
        if (n === null) return Effect.interrupt;
        return n > 0 ? Effect.txRetry : Effect.void;
      }),
      queueTransaction,
    );

    const enqueue: DrainableWorker<A>["enqueue"] = (element) =>
      TxQueue.offer(queue, element).pipe(
        Effect.flatMap((accepted) =>
          accepted
            ? TxRef.update(outstanding, (n) => (n === null ? null : n + 1))
            : Effect.interrupt,
        ),
        queueTransaction,
      );

    return { enqueue, drain } satisfies DrainableWorker<A>;
  });
