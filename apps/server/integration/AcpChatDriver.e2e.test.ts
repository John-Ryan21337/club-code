import type { SpawnOptions } from "node:child_process";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
  type ProviderSessionStartInput,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vitest";

import { CLUB_ACP_DEFAULT_MODEL } from "../src/provider/acp/ClubAcpProfiles.ts";
import { makeAcpChatDriver } from "../src/provider/Drivers/AcpChatDriver.ts";
import { makeProviderInstanceRegistry } from "../src/provider/Layers/ProviderInstanceRegistryLive.ts";

const fixturePath = fileURLToPath(
  new URL("../src/provider/acp/ClubAcpFakeAgent.cjs", import.meta.url),
);
const routeSpawn = vi.hoisted(() =>
  vi.fn<(command: string, args: readonly string[], options: SpawnOptions) => readonly string[]>(),
);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    // Insert the fixture script before the CLI arguments. Keep the real spawn,
    // stdio transport, executable validation, and process teardown.
    spawn: (command: string, args: readonly string[], options: SpawnOptions) =>
      actual.spawn(command, routeSpawn(command, args, options), options),
  };
});

it.each(["gemini", "grok", "axiom"] as const)(
  "runs a Supervised chat turn through the configured %s driver",
  async (kind) => {
    const executable = await realpath(process.execPath);
    const cwd = await realpath(process.cwd());
    routeSpawn
      .mockReset()
      .mockImplementation((command, args) =>
        command === executable ? [fixturePath, kind, "normal", ...args] : args,
      );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const provider = ProviderDriverKind.make(kind);
          const instanceId = ProviderInstanceId.make(`${kind}-local-fixture`);
          const threadId = ThreadId.make("fixture-thread");
          const { registry } = yield* makeProviderInstanceRegistry({
            drivers: [makeAcpChatDriver(kind)],
            configMap: {
              [instanceId]: {
                driver: provider,
                enabled: true,
                config: { binaryPath: executable },
                environment: [{ name: "OPENAI_API_KEY", value: "fixture-secret", sensitive: true }],
              },
            },
          });
          const instance = yield* registry.getInstance(instanceId);
          expect(instance).toBeDefined();
          const { adapter, snapshot } = instance!;
          expect(yield* snapshot.refresh).toMatchObject({ installed: true, instanceId });

          const events: ProviderRuntimeEvent[] = [];
          yield* adapter.streamEvents.pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                events.push(event);
              }),
            ),
            Effect.forkScoped,
          );

          const start: ProviderSessionStartInput = {
            provider,
            providerInstanceId: instanceId,
            threadId,
            cwd,
            runtimeMode: "approval-required",
            interactionMode: "default",
            modelSelection: { instanceId, model: CLUB_ACP_DEFAULT_MODEL },
          };
          yield* adapter.startSession({ ...start, runtimeMode: "full-access" }).pipe(Effect.flip);
          expect(routeSpawn).not.toHaveBeenCalled();

          expect(yield* adapter.startSession(start)).toMatchObject({
            status: "ready",
            provider,
            providerInstanceId: instanceId,
            threadId,
          });
          expect(routeSpawn).toHaveBeenCalledExactlyOnceWith(
            executable,
            expect.any(Array),
            expect.objectContaining({ cwd, shell: false }),
          );
          const { turnId } = yield* adapter.sendTurn({ threadId, input: "first" });
          yield* Effect.promise(() =>
            expect
              .poll(() => events.find((event) => event.type === "turn.completed"), {
                timeout: 12_000,
              })
              .toMatchObject({ threadId, providerInstanceId: instanceId, turnId }),
          );
          expect(events.filter((event) => event.type === "content.delta")).toMatchObject([
            {
              provider,
              providerInstanceId: instanceId,
              threadId,
              turnId,
              payload: { delta: "reply: first 🌿" },
            },
          ]);
          yield* adapter.stopSession(threadId);
        }),
      ),
    );
  },
);
