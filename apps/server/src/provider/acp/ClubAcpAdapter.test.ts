import { fileURLToPath } from "node:url";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSessionStartInput,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vitest";

import { makeClubAcpAdapter } from "./ClubAcpAdapter.ts";
import { ClubAcpConnection, ClubAcpConnectionError } from "./ClubAcpConnection.ts";
import {
  CLUB_ACP_DEFAULT_MODEL,
  resolveClubAcpLaunch,
  type ClubAcpDriver,
} from "./ClubAcpProfiles.ts";

const fakeAgent = fileURLToPath(new URL("./ClubAcpFakeAgent.cjs", import.meta.url));
const threadId = ThreadId.make("fixture-thread");
const anotherThread = ThreadId.make("another-thread");
const secret = "fake-private-provider-diagnostic";

function fixture(driver: ClubAcpDriver, scenario = "normal", enabled = true) {
  const provider = ProviderDriverKind.make(driver);
  const instanceId = ProviderInstanceId.make(`${driver}-fixture`);
  const input: ProviderSessionStartInput = {
    provider,
    providerInstanceId: instanceId,
    threadId,
    cwd: process.cwd(),
    runtimeMode: "approval-required",
    modelSelection: { instanceId, model: CLUB_ACP_DEFAULT_MODEL },
  };
  let launches = 0;
  return makeClubAcpAdapter({
    provider,
    instanceId,
    enabled,
    launch: async (startInput) => {
      launches++;
      const launch = await resolveClubAcpLaunch(driver, {
        ...startInput,
        binaryPath: process.execPath,
        environment: { ...process.env, CLUB_AUTH_SECRET: secret, OPENAI_API_KEY: secret },
      });
      return { ...launch, args: [fakeAgent, driver, scenario, ...launch.args] };
    },
  }).pipe(
    Effect.flatMap((adapter) =>
      Effect.gen(function* () {
        const events: ProviderRuntimeEvent[] = [];
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          ),
          Effect.forkScoped,
        );
        return { adapter, events, input, launches: () => launches };
      }),
    ),
  );
}

function awaitEvent(
  events: ProviderRuntimeEvent[],
  match: (event: ProviderRuntimeEvent) => boolean,
) {
  return Effect.promise(() =>
    expect.poll(() => events.find(match), { timeout: 12_000 }).toBeDefined(),
  );
}

describe("Club ACP adapter", () => {
  it.each(["gemini", "axiom"] as const)("runs %s through its real ACP launch profile", (driver) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { adapter, events, input } = yield* fixture(driver);
          const started = yield* adapter.startSession(input);
          expect(started).toMatchObject({
            status: "ready",
            provider: driver,
            providerInstanceId: input.providerInstanceId,
            threadId,
            model: CLUB_ACP_DEFAULT_MODEL,
          });
          if (driver === "axiom") expect(started.resumeCursor).toBeDefined();
          else expect(started.resumeCursor).toBeUndefined();
          const first = yield* adapter.sendTurn({ threadId, input: "first" });
          yield* awaitEvent(
            events,
            (event) => event.type === "turn.completed" && event.turnId === first.turnId,
          );
          expect(
            events
              .filter((event) => event.type === "content.delta")
              .map((event) => [event.turnId, event.payload.delta]),
          ).toEqual([[first.turnId, "reply: first 🌿"]]);
          expect(
            events.every(
              (event) =>
                event.threadId === threadId &&
                event.providerInstanceId === input.providerInstanceId,
            ),
          ).toBe(true);
          const second = yield* adapter.sendTurn({
            threadId,
            input: "second",
            ...(input.modelSelection && { modelSelection: input.modelSelection }),
          });
          yield* awaitEvent(
            events,
            (event) => event.type === "turn.completed" && event.turnId === second.turnId,
          );
          expect(events.findLast((event) => event.type === "content.delta")?.payload.delta).toBe(
            "reply: second 🌿",
          );
          expect(JSON.stringify(events)).not.toContain(secret);
          yield* adapter.stopSession(threadId);
          expect(yield* adapter.hasSession(threadId)).toBe(false);
        }),
      ),
    ),
  );

  it("rejects disabled, mismatched, and non-approval starts before spawning", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const disabled = yield* fixture("gemini", "normal", false);
          const enabled = yield* fixture("gemini");
          const badInputs = [
            { ...enabled.input, runtimeMode: "full-access" as const },
            { ...enabled.input, providerInstanceId: ProviderInstanceId.make("another-instance") },
            { ...enabled.input, cwd: "relative" },
            { ...enabled.input, additionalDirectories: [process.cwd()] },
          ];
          expect(
            yield* disabled.adapter.startSession(disabled.input).pipe(Effect.flip),
          ).toMatchObject({ _tag: "ProviderAdapterValidationError" });
          for (const input of badInputs) {
            expect(yield* enabled.adapter.startSession(input).pipe(Effect.flip)).toMatchObject({
              _tag: "ProviderAdapterValidationError",
            });
          }
          expect(disabled.launches() + enabled.launches()).toBe(0);
        }),
      ),
    ));

  it.each([
    ["gemini", "version", "version 1"],
    ["gemini", "auth-required", "Sign in"],
    ["gemini", "unsafe-setup", "approval mode"],
    ["axiom", "mode-no-update", "approval mode"],
    ["axiom", "mode-wrong-session", "approval mode"],
    ["axiom", "mode-wrong-value", "approval mode"],
  ] as const)("fails closed when %s reports %s during startup", (driver, scenario, message) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { adapter, input, events } = yield* fixture(driver, scenario);
          const error = yield* adapter.startSession(input).pipe(Effect.flip);
          expect(error.message).toContain(message);
          expect(error.message).not.toContain(secret);
          expect(events).toEqual([]);
          expect(yield* adapter.hasSession(threadId)).toBe(false);
        }),
      ),
    ),
  );

  it.each(["mode-before-ack", "mode-after-ack"])(
    "admits the exact Axiom confirmation update in %s order",
    (scenario) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { adapter, input } = yield* fixture("axiom", scenario);
            expect(yield* adapter.startSession(input)).toMatchObject({ status: "ready" });
          }),
        ),
      ),
  );

  it("rejects a persisted Gemini cursor before launch", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { adapter, input, launches } = yield* fixture("gemini");
          const stale = { ...input, resumeCursor: { version: 1, provider: "gemini" } };
          const error = yield* adapter.startSession(stale).pipe(Effect.flip);
          expect(error.message).toContain("cannot resume");
          expect(launches()).toBe(0);
        }),
      ),
    ));

  it("denies native permission and unsupported terminal requests without returning raw provider data", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { adapter, input, events } = yield* fixture("axiom");
          yield* adapter.startSession(input);
          const turn = yield* adapter.sendTurn({ threadId, input: "permission" });
          yield* awaitEvent(
            events,
            (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
          );
          expect(events.filter((event) => event.type === "runtime.warning")).toHaveLength(1);
          expect(events.find((event) => event.type === "content.delta")?.payload.delta).toBe(
            "permission and terminal request denied",
          );
          expect(JSON.stringify(events)).not.toContain(secret);
        }),
      ),
    ));

  it("cancels only the exact active turn and preserves the independent session", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { adapter, input, events } = yield* fixture("axiom");
          yield* adapter.startSession(input);
          yield* adapter.startSession({ ...input, threadId: anotherThread });
          const turn = yield* adapter.sendTurn({ threadId, input: "hold" });
          const second = yield* adapter.sendTurn({ threadId: anotherThread, input: "hold" });
          yield* adapter.interruptTurn(threadId, TurnId.make("wrong-turn"));
          expect(
            (yield* adapter.listSessions()).every((session) => session.status === "running"),
          ).toBe(true);
          yield* adapter.interruptTurn(threadId, turn.turnId);
          yield* awaitEvent(
            events,
            (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
          );
          expect(
            events.find((event) => event.type === "turn.completed" && event.turnId === turn.turnId)
              ?.payload,
          ).toMatchObject({ state: "interrupted" });
          expect(
            (yield* adapter.listSessions()).find((session) => session.threadId === anotherThread),
          ).toMatchObject({ status: "running", activeTurnId: second.turnId });
          const next = yield* adapter.sendTurn({ threadId, input: "after cancel" });
          yield* awaitEvent(
            events,
            (event) => event.type === "turn.completed" && event.turnId === next.turnId,
          );
        }),
      ),
    ));

  it("can retry a cancellation whose notification could not be delivered", async () => {
    const notify = vi.spyOn(ClubAcpConnection.prototype, "notify").mockImplementationOnce(() => {
      throw new ClubAcpConnectionError("Injected notification failure.");
    });
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { adapter, input, events } = yield* fixture("axiom");
            yield* adapter.startSession(input);
            const turn = yield* adapter.sendTurn({ threadId, input: "hold" });
            yield* adapter.interruptTurn(threadId, turn.turnId).pipe(Effect.flip);
            yield* adapter.interruptTurn(threadId, turn.turnId);
            yield* awaitEvent(events, (event) => event.type === "turn.completed");
            expect(notify).toHaveBeenCalledTimes(2);
            expect(yield* adapter.hasSession(threadId)).toBe(true);
          }),
        ),
      );
    } finally {
      notify.mockRestore();
    }
  });

  it("keeps a thread reserved until the previous process exit is confirmed", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const closeProcess = ClubAcpConnection.prototype.close;
    const close = vi
      .spyOn(ClubAcpConnection.prototype, "close")
      .mockImplementationOnce(async function (this: ClubAcpConnection) {
        await closeProcess.call(this);
        return false;
      });
    const exit = vi.spyOn(ClubAcpConnection.prototype, "whenExited").mockReturnValueOnce(promise);
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { adapter, input, launches } = yield* fixture("axiom");
            yield* adapter.startSession(input);
            yield* adapter.stopSession(threadId);
            const error = yield* adapter.startSession(input).pipe(Effect.flip);
            expect(error.message).toContain("has not exited");
            expect(launches()).toBe(1);
            yield* Effect.promise(async () => {
              resolve();
              await promise;
            });
            expect(yield* adapter.startSession(input)).toMatchObject({ status: "ready" });
            expect(launches()).toBe(2);
          }),
        ),
      );
    } finally {
      resolve();
      exit.mockRestore();
      close.mockRestore();
    }
  });

  it.each(["malformed", "oversized", "invalid-outcome", "downgrade", "die", "ignore-cancel"])(
    "releases a failed %s process and reconnects without replaying its prompt",
    (prompt) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { adapter, input, events } = yield* fixture("axiom");
            const session = yield* adapter.startSession(input);
            const turn = yield* adapter.sendTurn({ threadId, input: prompt });
            if (prompt === "ignore-cancel") yield* adapter.interruptTurn(threadId, turn.turnId);
            yield* awaitEvent(events, (event) => event.type === "session.exited");
            expect(
              events.filter(
                (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
              ),
            ).toHaveLength(1);
            expect(
              events.find(
                (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
              )?.payload,
            ).toMatchObject({
              state: prompt === "ignore-cancel" ? "interrupted" : "failed",
            });
            expect(yield* adapter.hasSession(threadId)).toBe(false);
            expect(session.resumeCursor).toBeDefined();
            expect(
              yield* adapter.startSession({ ...input, resumeCursor: session.resumeCursor }),
            ).toMatchObject({ status: "ready" });
            const next = yield* adapter.sendTurn({ threadId, input: "after restart" });
            yield* awaitEvent(
              events,
              (event) => event.type === "turn.completed" && event.turnId === next.turnId,
            );
            expect(
              events
                .filter((event) => event.type === "content.delta")
                .map((event) => event.payload.delta),
            ).toEqual(["reply: after restart 🌿"]);
            expect(JSON.stringify(events)).not.toContain(secret);
          }),
        ),
      ),
  );

  it("binds native resume to the exact thread and current Axiom account", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const normal = yield* fixture("axiom");
          const { resumeCursor } = yield* normal.adapter.startSession(normal.input);
          yield* normal.adapter.stopSession(threadId);
          const moved = yield* normal.adapter
            .startSession({ ...normal.input, threadId: anotherThread, resumeCursor })
            .pipe(Effect.flip);
          expect(moved.message).toContain("cannot resume");
          const changed = yield* fixture("axiom", "other-account");
          const signIn = yield* changed.adapter
            .startSession({ ...changed.input, resumeCursor })
            .pipe(Effect.flip);
          expect(signIn.message).toContain("cannot resume");
          expect(JSON.stringify(resumeCursor)).not.toContain(secret);
        }),
      ),
    ));
});
