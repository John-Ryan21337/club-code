import {
  GROK_API_DRIVER_KIND,
  GROK_API_KEY_NAME,
  ProviderInstanceId,
  ThreadId,
  type ProviderRuntimeEvent,
} from "@cafecode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vitest";

import { ServerConfig } from "../../config.ts";
import { ServerSettingsLive, ServerSettingsService } from "../../serverSettings.ts";
import { BUILT_IN_DRIVERS } from "../builtInDrivers.ts";
import { deriveProviderInstanceConfigMap } from "../Layers/ProviderInstanceRegistryHydration.ts";
import { makeProviderInstanceRegistry } from "../Layers/ProviderInstanceRegistryLive.ts";
import { GrokApiDriver } from "./GrokApiDriver.ts";

it("gates a configured Grok API adapter on current consent, model and exact key", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () =>
        new Response(
          'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"fixture","object":"response","status":"in_progress","store":false,"output":[]}}\n\n' +
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"delta":"Hello"}\n\n' +
            'event: response.completed\ndata: {"type":"response.completed","sequence_number":2,"response":{"id":"fixture","status":"completed","store":false,"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}]}]}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
  vi.stubGlobal("fetch", fetch);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        expect(BUILT_IN_DRIVERS).toContain(GrokApiDriver);
        expect(Object.keys(deriveProviderInstanceConfigMap(yield* settings.getSettings))).toEqual([
          "codex",
          "claudeAgent",
          "opencode",
        ]);
        const instanceId = ProviderInstanceId.make("grokApi_fixture");
        const threadId = ThreadId.make("grok-api-fixture-thread");
        const model = "grok-fixture";
        const key = { name: GROK_API_KEY_NAME, value: "xai-fixture-key", sensitive: true };
        const configured = {
          driver: GROK_API_DRIVER_KIND,
          enabled: true,
          config: { model, allowPaidUsage: true },
          environment: [key],
        };
        const saved = yield* settings.updateSettings({
          providerInstances: { [instanceId]: configured },
        });
        const { registry } = yield* makeProviderInstanceRegistry({
          drivers: [GrokApiDriver],
          configMap: deriveProviderInstanceConfigMap(saved),
        });
        const instance = (yield* registry.getInstance(instanceId))!;
        expect(yield* instance.snapshot.refresh).toMatchObject({
          instanceId,
          availability: "available",
          auth: { status: "unknown" },
          models: [{ slug: model, capabilities: {} }],
        });
        const { adapter } = instance;
        const events: ProviderRuntimeEvent[] = [];
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }),
          ),
          Effect.forkScoped,
        );
        yield* adapter.startSession({
          threadId,
          provider: GROK_API_DRIVER_KIND,
          providerInstanceId: instanceId,
          runtimeMode: "approval-required",
          interactionMode: "default",
          modelSelection: { instanceId, model },
        });
        expect(fetch).not.toHaveBeenCalled();
        const turn = yield* adapter.sendTurn({ threadId, input: "First text" });
        yield* Effect.promise(() =>
          expect
            .poll(() =>
              events.find(
                (event) => event.type === "turn.completed" && event.turnId === turn.turnId,
              ),
            )
            .toMatchObject({ payload: { state: "completed" } }),
        );
        expect(events.find((event) => event.type === "content.delta")).toMatchObject({
          providerInstanceId: instanceId,
          payload: { delta: "Hello" },
        });
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
          "https://api.x.ai/v1/responses",
          expect.objectContaining({
            headers: expect.objectContaining({ authorization: `Bearer ${key.value}` }),
          }),
        );

        for (const entry of [
          { ...configured, config: { model, allowPaidUsage: false } },
          { ...configured, config: { model: "grok-new", allowPaidUsage: true } },
          { ...configured, environment: [{ ...key, value: "xai-rotated-fixture" }] },
        ]) {
          yield* settings.updateSettings({ providerInstances: { [instanceId]: entry } });
          yield* adapter.sendTurn({ threadId, input: "Do not send" }).pipe(Effect.flip);
          expect(fetch).toHaveBeenCalledTimes(1);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerSettingsLive.pipe(
            Layer.provide(
              ServerConfig.layerTest(process.cwd(), { prefix: "grok-api-driver-test-" }),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
