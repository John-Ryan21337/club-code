import { it } from "@effect/vitest";
import { describe, expect } from "vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeDrainableWorker } from "./DrainableWorker.ts";

/** Collects log messages so a test can assert on what the worker reported. */
const makeLogCapture = () => {
  const messages: string[] = [];
  const logger = Logger.make(({ message }) => {
    messages.push(String(message));
  });
  return {
    messages,
    layer: Logger.layer([logger], { mergeWithExisting: false }),
  };
};

describe("makeDrainableWorker", () => {
  it.live("resumes an offer if a queue slot opens as the transaction waits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const processed: string[] = [];
        const worker = yield* makeDrainableWorker(
          (item: string) =>
            Effect.gen(function* () {
              if (item === "active") {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              processed.push(item);
            }),
          { capacity: 1 },
        );

        yield* worker.enqueue("active");
        yield* Deferred.await(started);
        yield* worker.enqueue("buffered");

        const scheduler = new Scheduler.MixedScheduler();
        let yielded = false;
        scheduler.shouldYield = (fiber) => {
          const tx = Context.getOption(fiber.context, Effect.Transaction);
          if (yielded || tx._tag !== "Some" || !tx.value.retry) return false;
          yielded = true;
          return true;
        };
        const waiting = yield* worker.enqueue("waiting").pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild({ startImmediately: true }),
        );

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(waiting).pipe(Effect.timeout("2 seconds"));
        yield* worker.drain;
        expect(processed).toEqual(["active", "buffered", "waiting"]);
      }),
    ),
  );

  it.live("drains bounded concurrent producers through scheduler yields", () => {
    const exercise = Effect.scoped(
      Effect.gen(function* () {
        const processed: number[] = [];
        const worker = yield* makeDrainableWorker(
          (item: number) =>
            Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => void processed.push(item)))),
          { capacity: 3 },
        );
        const streams = Array.from({ length: 4 }, (_, source) => {
          const items = Array.from({ length: 128 }, (_, index) => source * 128 + index);
          return Stream.fromIterable(items).pipe(Stream.runForEach(worker.enqueue));
        });
        yield* Effect.all(streams, { concurrency: "unbounded", discard: true });
        yield* worker.drain;
        for (let source = 0; source < streams.length; source++) {
          expect(processed.filter((item) => Math.floor(item / 128) === source)).toEqual(
            Array.from({ length: 128 }, (_, index) => source * 128 + index),
          );
        }
        expect(processed).toHaveLength(512);
      }),
    );
    return Effect.forEach(
      [5, 7, 12, 21, 43, 65, 97, 128, 200],
      (budget) =>
        exercise.pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
          Effect.timeout("2 seconds"),
        ),
      { discard: true },
    );
  });

  it.live("backpressures FIFO producers and removes an interrupted offer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const processed: string[] = [];
        const worker = yield* makeDrainableWorker(
          (item: string) =>
            Effect.gen(function* () {
              if (item === "active") {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              processed.push(item);
            }),
          { capacity: 1 },
        );

        yield* worker.enqueue("active");
        yield* Deferred.await(started);
        yield* worker.enqueue("buffered");

        const cancelled = yield* Effect.forkChild(worker.enqueue("cancelled"), {
          startImmediately: true,
        });
        const next = yield* Effect.forkChild(worker.enqueue("next"), { startImmediately: true });
        const last = yield* Effect.forkChild(worker.enqueue("last"), { startImmediately: true });
        const firstDrain = yield* Effect.forkChild(worker.drain, { startImmediately: true });
        const secondDrain = yield* Effect.forkChild(worker.drain, { startImmediately: true });

        for (const fiber of [cancelled, next, last, firstDrain, secondDrain]) {
          expect(fiber.pollUnsafe()).toBeUndefined();
        }
        yield* Fiber.interrupt(cancelled);
        expect(Exit.hasInterrupts(yield* Fiber.await(cancelled))).toBe(true);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.joinAll([next, last, firstDrain, secondDrain]);
        yield* worker.drain;

        expect(processed).toEqual(["active", "buffered", "next", "last"]);
      }),
    ),
  );

  it.live("backpressures a queue subscriber and resumes it in FIFO batches", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* Queue.bounded<string>(4);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const batches: string[][] = [];
        const accepted: string[] = [];
        const processed: string[] = [];
        const worker = yield* makeDrainableWorker(
          (_item: string) => Effect.die("expected a batch processor"),
          {
            capacity: 2,
            batch: {
              maxSize: 3,
              makeProcessor: (items) => {
                batches.push([...items]);
                return (item) =>
                  Effect.gen(function* () {
                    if (item === "active") {
                      yield* Deferred.succeed(started, undefined);
                      yield* Deferred.await(release);
                    }
                    processed.push(item);
                  });
              },
            },
          },
        );
        yield* worker.enqueue("active");
        yield* Deferred.await(started);
        yield* Queue.offerAll(source, ["one", "two", "three", "four"]);
        const subscriber = yield* Stream.fromQueue(source).pipe(
          Stream.take(4),
          Stream.runForEach((item) =>
            worker.enqueue(item).pipe(Effect.tap(() => Effect.sync(() => accepted.push(item)))),
          ),
          Effect.forkChild({ startImmediately: true }),
        );

        expect(accepted).toEqual(["one", "two"]);
        expect(subscriber.pollUnsafe()).toBeUndefined();
        expect(processed).toEqual([]);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(subscriber);
        yield* worker.drain;
        expect(batches[0]).toEqual(["active"]);
        expect(batches[1]).toEqual(["one", "two"]);
        expect(accepted).toEqual(["one", "two", "three", "four"]);
        expect(processed).toEqual(["active", ...accepted]);
      }),
    ),
  );

  it.live("interrupts waiting offers and drains when scope closure cancels work", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Scope.fork(yield* Effect.scope, "parallel");
        const started = yield* Deferred.make<void>();
        const stopping = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        const processed: string[] = [];
        const worker = yield* makeDrainableWorker(
          (item: string) =>
            item === "active"
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Deferred.succeed(stopping, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                    ),
                  ),
                )
              : Effect.sync(() => void processed.push(item)),
          { capacity: 1 },
        ).pipe(Scope.provide(scope));

        yield* worker.enqueue("active");
        yield* Deferred.await(started);
        yield* worker.enqueue("buffered");
        const waiting = yield* Effect.forkChild(worker.enqueue("waiting"), {
          startImmediately: true,
        });
        const draining = yield* Effect.forkChild(worker.drain, { startImmediately: true });
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));

        yield* Effect.gen(function* () {
          yield* Deferred.await(stopping);
          expect(closing.pollUnsafe()).toBeUndefined();
          expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true);
          expect(Exit.hasInterrupts(yield* Fiber.await(draining))).toBe(true);
          expect(Exit.hasInterrupts(yield* Effect.exit(worker.enqueue("closed")))).toBe(true);
        }).pipe(
          Effect.timeout("5 seconds"),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        );
        yield* Fiber.join(closing);
        expect(processed).toEqual([]);
      }),
    ),
  );

  it.live("rejects invalid capacities", () =>
    Effect.scoped(
      Effect.forEach(
        [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1],
        (capacity) =>
          Effect.exit(makeDrainableWorker(() => Effect.void, { capacity })).pipe(
            Effect.tap((exit) => {
              expect(Exit.hasDies(exit)).toBe(true);
            }),
          ),
        { discard: true },
      ),
    ),
  );

  it.live(
    "processes bounded batches in FIFO order and waits for a batch after item failures",
    () => {
      const logs = makeLogCapture();

      return Effect.scoped(
        Effect.gen(function* () {
          const firstStarted = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const heldStarted = yield* Deferred.make<void>();
          const releaseHeld = yield* Deferred.make<void>();
          const drained = yield* Deferred.make<void>();
          const batches: Array<ReadonlyArray<string>> = [];
          const attempted: Array<readonly [string, number]> = [];
          const worker = yield* makeDrainableWorker(
            (_item: string): Effect.Effect<void, string> =>
              Effect.die("expected a batch processor"),
            {
              name: "test-batch-worker",
              batch: {
                maxSize: 3,
                makeProcessor: (items) => {
                  batches.push(items);
                  return (item, index) => {
                    attempted.push([item, index]);
                    if (item === "defect") throw new Error("synchronous processor defect");
                    if (item === "failure") return Effect.fail("processor failure");
                    if (item === "first") {
                      return Deferred.succeed(firstStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseFirst)),
                      );
                    }
                    if (item === "held") {
                      return Deferred.succeed(heldStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseHeld)),
                      );
                    }
                    return Effect.void;
                  };
                },
              },
            },
          );

          yield* worker.enqueue("first");
          yield* Deferred.await(firstStarted);
          for (const item of ["failure", "defect", "held", "last"]) yield* worker.enqueue(item);
          yield* Effect.forkChild(
            worker.drain.pipe(Effect.andThen(Deferred.succeed(drained, undefined))),
          );
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Deferred.await(heldStarted);
          expect(yield* Deferred.isDone(drained)).toBe(false);
          expect(batches).toEqual([["first"], ["failure", "defect", "held"]]);

          yield* Deferred.succeed(releaseHeld, undefined);
          yield* Deferred.await(drained);
          expect(batches).toEqual([["first"], ["failure", "defect", "held"], ["last"]]);
          expect(attempted).toEqual([
            ["first", 0],
            ["failure", 0],
            ["defect", 1],
            ["held", 2],
            ["last", 0],
          ]);
          expect(
            logs.messages.filter((message) => message.includes("drainable worker item failed")),
          ).toHaveLength(2);
        }),
      ).pipe(Effect.provide(logs.layer));
    },
  );

  it.live("waits for work enqueued during active processing before draining", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const processed: string[] = [];
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondStarted = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();

        const worker = yield* makeDrainableWorker((item: string) =>
          Effect.gen(function* () {
            if (item === "first") {
              yield* Deferred.succeed(firstStarted, undefined).pipe(Effect.orDie);
              yield* Deferred.await(releaseFirst);
            }

            if (item === "second") {
              yield* Deferred.succeed(secondStarted, undefined).pipe(Effect.orDie);
              yield* Deferred.await(releaseSecond);
            }

            processed.push(item);
          }),
        );

        yield* worker.enqueue("first");
        yield* Deferred.await(firstStarted);

        const drained = yield* Deferred.make<void>();
        yield* Effect.forkChild(
          worker.drain.pipe(
            Effect.tap(() => Deferred.succeed(drained, undefined).pipe(Effect.orDie)),
          ),
        );

        yield* worker.enqueue("second");
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Deferred.await(secondStarted);

        expect(yield* Deferred.isDone(drained)).toBe(false);

        yield* Deferred.succeed(releaseSecond, undefined);
        yield* Deferred.await(drained);

        expect(processed).toEqual(["first", "second"]);
      }),
    ),
  );

  // Regression: an item that failed with an interrupt-only cause used to end
  // the worker loop silently. Every later item was accepted and never
  // processed. The interruption here is not aimed at the worker fiber: it is
  // the kind of cause a caller receives from shared state that another,
  // cancelled fiber left behind.
  it.live("keeps processing after an item fails with an interruption aimed elsewhere", () => {
    const logs = makeLogCapture();

    return Effect.scoped(
      Effect.gen(function* () {
        const processed: string[] = [];

        const worker = yield* makeDrainableWorker(
          (item: string) =>
            item === "poisoned"
              ? Effect.failCause(Cause.interrupt(123))
              : Effect.sync(() => {
                  processed.push(item);
                }),
          { name: "test-worker" },
        );

        yield* worker.enqueue("before");
        yield* worker.enqueue("poisoned");
        yield* worker.enqueue("after");
        // `drain` resolves only if the poisoned item was accounted for and the
        // loop went on to process the item behind it.
        yield* worker.drain;

        expect(processed).toEqual(["before", "after"]);
        expect(
          logs.messages.filter((message) =>
            message.includes("interruption that was not aimed at the worker"),
          ),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(logs.layer));
  });

  it.live("keeps processing after an item fails or dies", () => {
    const logs = makeLogCapture();

    return Effect.scoped(
      Effect.gen(function* () {
        const processed: string[] = [];

        const worker = yield* makeDrainableWorker((item: string) => {
          if (item === "fails") {
            return Effect.fail("typed failure");
          }
          if (item === "dies") {
            return Effect.die(new Error("defect"));
          }
          return Effect.sync(() => {
            processed.push(item);
          });
        });

        yield* worker.enqueue("fails");
        yield* worker.enqueue("dies");
        yield* worker.enqueue("after");
        yield* worker.drain;

        expect(processed).toEqual(["after"]);
        expect(
          logs.messages.filter((message) => message.includes("drainable worker item failed")),
        ).toHaveLength(2);
      }),
    ).pipe(Effect.provide(logs.layer));
  });

  // The worker's failure handler must never see the worker's own interruption.
  // Effect 4.0.0-beta.59 skips failure handlers for a fiber that is being
  // interrupted, and the worker relies on that. If a later Effect version
  // changed it, the worker would log a misleading warning or take the next
  // item during shutdown; this test fails in both cases.
  it.live("stops when its scope closes while an item is in progress", () => {
    const logs = makeLogCapture();

    return Effect.gen(function* () {
      const scope = yield* Scope.make();
      const started = yield* Deferred.make<void>();
      const processed: string[] = [];

      const worker = yield* makeDrainableWorker((item: string) =>
        Effect.gen(function* () {
          if (item === "blocked") {
            yield* Deferred.succeed(started, undefined);
            yield* Effect.never;
          }
          processed.push(item);
        }),
      ).pipe(Scope.provide(scope));

      yield* worker.enqueue("blocked");
      yield* worker.enqueue("never-reached");
      yield* Deferred.await(started);

      // Fails the test by timing out if the worker ignores its interruption.
      yield* Scope.close(scope, Exit.void);

      expect(processed).toEqual([]);
      expect(logs.messages.filter((message) => message.includes("drainable worker"))).toEqual([]);
    }).pipe(Effect.provide(logs.layer));
  });
});
