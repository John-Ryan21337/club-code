import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it, assert } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as CodexErrors from "effect-codex-app-server/errors";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettings,
  type ServerProvider,
  type ServerProviderSlashCommand,
  type ServerSettings as ContractServerSettings,
} from "@cafecode/contracts";
import * as PlatformError from "effect/PlatformError";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";
import { deepMerge } from "@cafecode/shared/Struct";
import { createModelCapabilities } from "@cafecode/shared/model";
import { applyServerSettingsPatch } from "@cafecode/shared/serverSettings";

import {
  buildCodexProviderAppServerArgs,
  checkCodexCliProviderStatus,
  checkCodexOssProviderStatus,
  checkCodexProviderStatus,
  CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE,
  discoverLmStudioModels,
  isCodexCliLoginStatusProbeInconclusive,
  makePendingCodexProvider,
  parseLmStudioModelInventory,
  reconcileLmStudioModelDiscovery,
  type CodexAppServerProviderSnapshot,
} from "./CodexProvider.ts";
import {
  checkClaudeProviderStatus,
  formatClaudeModelUpgradeMessage,
  formatClaudeSubscriptionAuthLabel,
  getBuiltInClaudeModelsForVersion,
} from "./ClaudeProvider.ts";
import { OpenCodeRuntimeLive } from "../opencodeRuntime.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import {
  deriveProviderInstanceConfigMap,
  ProviderInstanceRegistryHydrationLive,
} from "./ProviderInstanceRegistryHydration.ts";
import {
  haveProvidersChanged,
  INITIAL_PROVIDER_REFRESH_CONCURRENCY,
  mergeProviderAccountRateLimitWindow,
  mergeProviderSnapshot,
  mergeProviderSnapshots,
  ProviderRegistryLive,
  selectProvidersByKind,
} from "./ProviderRegistry.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../../serverSettings.ts";
import {
  hydrateCachedProvider,
  readProviderStatusCache,
  resolveProviderStatusCachePath,
} from "../providerStatusCache.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import { ProviderInstanceRegistry } from "../Services/ProviderInstanceRegistry.ts";
import { ProviderInstanceRegistryMutator } from "../Services/ProviderInstanceRegistryMutator.ts";
import { ProviderRegistry } from "../Services/ProviderRegistry.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// Registry tests provide narrow process-spawner fakes for the provider under
// test. Keep OpenCode disabled in that shared fixture so unrelated tests do not
// try to boot a fake `opencode serve` process and wait for a readiness line the
// fake was never designed to emit.
const encodedDefaultServerSettings = deepMerge(encodeServerSettings(DEFAULT_SERVER_SETTINGS), {
  providers: { opencode: { enabled: false } },
});

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const defaultCodexSettings: CodexSettings = decodeCodexSettings({});
const disabledCodexSettings: CodexSettings = decodeCodexSettings({
  enabled: false,
});

// ── Test helpers ────────────────────────────────────────────────────

const encoder = new TextEncoder();

const TestHttpClientLive = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
};

function claudeCapabilities(overrides: Partial<TestClaudeCapabilities> = {}) {
  return () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      slashCommands: [],
      ...overrides,
    });
}

const noClaudeCapabilities = () =>
  Effect.sync(() => undefined as TestClaudeCapabilities | undefined);

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockSpawnerLayer(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as { args: ReadonlyArray<string> };
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
}

function recordingMockSpawnerLayer(
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  const commands: Array<{
    readonly args: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv | undefined;
  }> = [];
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const cmd = command as unknown as {
        args: ReadonlyArray<string>;
        options?: {
          readonly env?: NodeJS.ProcessEnv;
        };
      };
      commands.push({ args: cmd.args, env: cmd.options?.env });
      return Effect.succeed(mockHandle(handler(cmd.args)));
    }),
  );
  return { layer, commands };
}

function encodeJwtPart(value: unknown): string {
  return Buffer.from(encodeUnknownJsonString(value), "utf8").toString("base64url");
}

function makeUnsignedJwt(payload: Record<string, unknown>): string {
  return `${encodeJwtPart({ alg: "none", typ: "JWT" })}.${encodeJwtPart(payload)}.signature`;
}

function failingSpawnerLayer(description: string) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description,
        }),
      ),
    ),
  );
}

function hangingScopedSpawnerLayer(killCalls: Ref.Ref<number>) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        const handle = ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Ref.update(killCalls, (current) => current + 1),
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.never,
          stderr: Stream.never,
          all: Stream.never,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
        yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
        return handle;
      }),
    ),
  );
}

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerProvider["models"][number]["capabilities"]>;

function makeCodexProbeSnapshot(
  input: Partial<CodexAppServerProviderSnapshot> = {},
): CodexAppServerProviderSnapshot {
  return {
    version: "1.0.0",
    account: {
      account: {
        type: "chatgpt",
        email: "test@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: false,
    },
    models: [
      {
        slug: "gpt-live-codex",
        name: "GPT Live Codex",
        isCustom: false,
        capabilities: codexModelCapabilities,
      },
    ],
    skills: [],
    ...input,
  };
}

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      readGrokApiCredentials: () => Effect.succeed(undefined),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      get streamChanges() {
        return Stream.concat(Stream.fromEffect(Ref.get(settingsRef)), Stream.fromPubSub(changes));
      },
    } satisfies ServerSettingsShape;
  });
}

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettingsService.layerTest(), TestHttpClientLive))(
  "ProviderRegistry",
  (it) => {
    describe("checkCodexProviderStatus", () => {
      it("orders explicit LM Studio flags before the app-server subcommand", () => {
        assert.deepStrictEqual(buildCodexProviderAppServerArgs(true), [
          "--oss",
          "--local-provider",
          "lmstudio",
          "-c",
          'model_provider="lmstudio"',
          "app-server",
        ]);
        assert.deepStrictEqual(buildCodexProviderAppServerArgs(false), ["app-server"]);
      });

      it.effect("uses the app-server account and model list for provider status", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                skills: [
                  {
                    name: "github:gh-fix-ci",
                    path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
                    enabled: true,
                    displayName: "CI Debug",
                    shortDescription: "Debug failing GitHub Actions checks",
                  },
                ],
              }),
            ),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, "1.0.0");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "chatgpt");
          assert.strictEqual(status.auth.label, "ChatGPT Pro 20x Subscription");
          assert.strictEqual(status.auth.email, "test@example.com");
          assert.deepStrictEqual(status.models, [
            {
              slug: "gpt-live-codex",
              name: "GPT Live Codex",
              isCustom: false,
              capabilities: codexModelCapabilities,
            },
          ]);
          assert.deepStrictEqual(status.skills, [
            {
              name: "github:gh-fix-ci",
              path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
              enabled: true,
              displayName: "CI Debug",
              shortDescription: "Debug failing GitHub Actions checks",
            },
          ]);
        }),
      );

      it.effect("labels Codex OSS sessions as local LM Studio without cloud login", () =>
        Effect.gen(function* () {
          let receivedOssMode = false;
          const status = yield* checkCodexProviderStatus(
            decodeCodexSettings({ ossMode: true }),
            (input) => {
              receivedOssMode = input.ossMode === true;
              return Effect.succeed(
                makeCodexProbeSnapshot({
                  account: {
                    account: null,
                    requiresOpenaiAuth: true,
                  },
                }),
              );
            },
          );

          assert.strictEqual(receivedOssMode, true);
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(status.auth.type, "local");
          assert.strictEqual(status.auth.label, "LM Studio / Codex OSS");
          assert.deepStrictEqual(
            status.models.map((model) => model.slug),
            ["gpt-live-codex"],
          );
          assert.match(status.message ?? "", /LM Studio/);
        }),
      );

      it.effect("warns when a successful Codex OSS probe reports no local models", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(
            decodeCodexSettings({ ossMode: true }),
            () => Effect.succeed(makeCodexProbeSnapshot({ models: [] })),
          );

          assert.strictEqual(status.status, "warning");
          assert.deepStrictEqual(status.models, []);
          assert.match(status.message ?? "", /no local models/i);
        }),
      );

      it.effect("never borrows configured cloud model slugs into LM Studio snapshots", () =>
        Effect.gen(function* () {
          const settings = decodeCodexSettings({
            ossMode: true,
            customModels: ["gpt-5.6-sol", "cloud/custom-model"],
          });

          const pending = yield* makePendingCodexProvider(settings);
          assert.deepStrictEqual(pending.models, []);

          const failed = yield* checkCodexProviderStatus(settings, () =>
            Effect.fail(
              new CodexErrors.CodexAppServerSpawnError({
                command: "codex --oss --local-provider lmstudio app-server",
                cause: new Error("spawn failed"),
              }),
            ),
          );
          assert.strictEqual(failed.status, "error");
          assert.deepStrictEqual(failed.models, []);
        }),
      );

      it("uses LM Studio callable inventory and excludes embedding-only models", () => {
        const models = parseLmStudioModelInventory(
          {
            object: "list",
            data: [
              { id: "openai/gpt-oss-20b", object: "model" },
              { id: "text-embedding-nomic-embed-text-v1.5", object: "model" },
            ],
          },
          {
            models: [
              {
                type: "llm",
                key: "openai/gpt-oss-20b",
                display_name: "GPT OSS 20B",
                loaded_instances: [{ id: "openai/gpt-oss-20b" }],
              },
              {
                type: "embedding",
                key: "text-embedding-nomic-embed-text-v1.5",
                display_name: "Nomic Embed",
                loaded_instances: [{ id: "text-embedding-nomic-embed-text-v1.5" }],
              },
            ],
          },
        );

        assert.deepStrictEqual(models, [
          {
            slug: "openai/gpt-oss-20b",
            name: "GPT OSS 20B",
            isCustom: false,
            capabilities: null,
          },
        ]);
      });

      it("deduplicates and bounds LM Studio callable model identifiers", () => {
        const oversizedId = "m".repeat(257);
        const models = parseLmStudioModelInventory({
          data: [
            { id: " local/chat-model " },
            { id: "local/chat-model" },
            { id: "" },
            { id: oversizedId },
          ],
        });

        assert.deepStrictEqual(models, [
          {
            slug: "local/chat-model",
            name: "local/chat-model",
            isCustom: false,
            capabilities: null,
          },
        ]);
      });

      it.effect("discovers served LM Studio models from the configured endpoint", () =>
        Effect.gen(function* () {
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/api/v1/models")
                  ? Response.json({
                      models: [
                        {
                          type: "llm",
                          key: "openai/gpt-oss-20b",
                          display_name: "GPT OSS 20B",
                          loaded_instances: [{ id: "openai/gpt-oss-20b" }],
                        },
                      ],
                    })
                  : Response.json({
                      data: [{ id: "openai/gpt-oss-20b" }],
                    }),
              ),
            ),
          );

          const discovery = yield* discoverLmStudioModels("http://127.0.0.1:1234/v1", client);
          assert.strictEqual(discovery.status, "ready");
          assert.deepStrictEqual(
            discovery.models.map((model) => model.slug),
            ["openai/gpt-oss-20b"],
          );

          const appServerSnapshot = yield* checkCodexProviderStatus(
            decodeCodexSettings({ ossMode: true }),
            () => Effect.succeed(makeCodexProbeSnapshot({ models: [] })),
          );
          const reconciled = reconcileLmStudioModelDiscovery(appServerSnapshot, discovery);
          assert.strictEqual(reconciled.status, "ready");
          assert.deepStrictEqual(
            reconciled.models.map((model) => model.slug),
            ["openai/gpt-oss-20b"],
          );
        }),
      );

      it.effect("preserves an HTTPS reverse-proxy prefix for native model metadata", () =>
        Effect.gen(function* () {
          const requests: string[] = [];
          const client = HttpClient.make((request) => {
            requests.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/api/v1/models")
                  ? Response.json({
                      models: [
                        {
                          type: "llm",
                          key: "local/chat-model",
                          display_name: "Local Chat Model",
                          loaded_instances: [{ id: "local/chat-model" }],
                        },
                      ],
                    })
                  : Response.json({ data: [{ id: "local/chat-model" }] }),
              ),
            );
          });

          const discovery = yield* discoverLmStudioModels(
            "https://models.example.test/team/v1",
            client,
          );

          assert.strictEqual(discovery.status, "ready");
          assert.deepStrictEqual(requests, [
            "https://models.example.test/team/v1/models",
            "https://models.example.test/team/api/v1/models",
          ]);
        }),
      );

      it.effect("does not follow LM Studio model-discovery redirects", () =>
        Effect.gen(function* () {
          const requests: Array<{ readonly url: string; readonly redirect: string }> = [];
          const discovery = yield* Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            return yield* discoverLmStudioModels("http://127.0.0.1:1234/v1", client);
          }).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.Fetch, (url, init) => {
              requests.push({
                url: String(url),
                redirect: init?.redirect ?? "follow",
              });
              return Promise.resolve(
                new Response(null, {
                  status: 302,
                  headers: { location: "http://169.254.169.254/latest/meta-data/" },
                }),
              );
            }),
          );

          assert.strictEqual(discovery.status, "offline");
          assert.match(discovery.message, /Redirects are not followed/);
          assert.deepStrictEqual(requests, [
            {
              url: "http://127.0.0.1:1234/v1/models",
              redirect: "manual",
            },
          ]);
        }),
      );

      it.effect("bounds the LM Studio model-list response body", () =>
        Effect.gen(function* () {
          const oversizedPayload = `{"data":[{"id":"${"m".repeat(2 * 1024 * 1024)}"}]}`;
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(oversizedPayload, {
                  headers: { "content-type": "application/json" },
                }),
              ),
            ),
          );

          const discovery = yield* discoverLmStudioModels("http://127.0.0.1:1234/v1", client);
          assert.strictEqual(discovery.status, "invalid-response");
          assert.match(discovery.message, /oversized/);
        }),
      );

      it.effect("times out and cancels a stalled LM Studio response body", () =>
        Effect.gen(function* () {
          let cancelCount = 0;
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  new ReadableStream<Uint8Array>({
                    cancel: () => {
                      cancelCount += 1;
                    },
                  }),
                  { headers: { "content-type": "application/json" } },
                ),
              ),
            ),
          );

          const fiber = yield* discoverLmStudioModels("http://127.0.0.1:1234/v1", client).pipe(
            Effect.forkChild,
          );
          yield* TestClock.adjust("3 seconds");
          const discovery = yield* Fiber.join(fiber);

          assert.strictEqual(discovery.status, "offline");
          assert.strictEqual(cancelCount, 1);
        }),
      );

      it.effect("reports LM Studio authentication without leaking cloud models", () =>
        Effect.gen(function* () {
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: 401, statusText: "Unauthorized" }),
              ),
            ),
          );
          const discovery = yield* discoverLmStudioModels("http://127.0.0.1:1234/v1", client);
          assert.strictEqual(discovery.status, "authentication-required");
          assert.match(discovery.message, /cannot send LM Studio API tokens/i);

          const appServerSnapshot = yield* checkCodexProviderStatus(
            decodeCodexSettings({ ossMode: true }),
            () => Effect.succeed(makeCodexProbeSnapshot()),
          );
          const reconciled = reconcileLmStudioModelDiscovery(appServerSnapshot, discovery);
          assert.strictEqual(reconciled.status, "error");
          assert.deepStrictEqual(reconciled.models, []);
        }),
      );

      it.effect("does not downgrade a failed Codex runtime when LM Studio is merely empty", () =>
        Effect.gen(function* () {
          const provider = yield* checkCodexProviderStatus(
            decodeCodexSettings({ ossMode: true }),
            () => Effect.succeed(makeCodexProbeSnapshot()),
          );
          const failedProvider = {
            ...provider,
            status: "error" as const,
            message: "Codex app-server failed to start.",
          };

          const reconciled = reconcileLmStudioModelDiscovery(failedProvider, {
            status: "empty",
            models: [],
            message: "LM Studio is online but exposes no chat models.",
          });

          assert.strictEqual(reconciled.status, "error");
          assert.strictEqual(reconciled.message, "Codex app-server failed to start.");
          assert.deepStrictEqual(reconciled.models, []);
        }),
      );

      it.effect("labels the Codex ent26 plan as an Enterprise subscription", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: {
                    type: "chatgpt",
                    email: "enterprise@example.com",
                    planType: "ent26",
                  },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.label, "ChatGPT Enterprise Subscription");
        }),
      );

      it.effect("labels the Codex 0.147 Business ProLite plan as Business", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: {
                    type: "chatgpt",
                    email: "business@example.com",
                    planType: "self_serve_business_prolite",
                  },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.label, "ChatGPT Business Subscription");
        }),
      );

      it.effect("labels the Codex 0.163 Pro Max plan as Pro Max", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: {
                    type: "chatgpt",
                    email: "promax@example.com",
                    planType: "promax",
                  },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.label, "ChatGPT Pro Max Subscription");
        }),
      );

      for (const [planType, label] of [
        ["sci", "Academic Researchers"],
        ["sci_plus", "Academic Researchers Plus"],
      ] as const) {
        it.effect(`labels the Codex ${planType} research plan`, () =>
          Effect.gen(function* () {
            const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
              Effect.succeed(
                makeCodexProbeSnapshot({
                  account: {
                    account: { type: "chatgpt", email: "researcher@example.com", planType },
                    requiresOpenaiAuth: false,
                  },
                }),
              ),
            );
            assert.strictEqual(status.auth.label, label);
            assert.strictEqual(status.auth.status, "authenticated");
          }),
        );
      }

      it.effect("recognizes the native Google Cloud Vertex AI account", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: { type: "gcp" },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );
          assert.strictEqual(status.auth.label, "Google Cloud Vertex AI");
          assert.strictEqual(status.auth.status, "authenticated");
        }),
      );

      it.effect.each(["enterprise_cbp_automation", "hc_consumption", "law", "finserv"] as const)(
        "labels the Codex %s plan as Enterprise",
        (planType) =>
          Effect.gen(function* () {
            const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
              Effect.succeed(
                makeCodexProbeSnapshot({
                  account: {
                    account: {
                      type: "chatgpt",
                      email: "automation@example.com",
                      planType,
                    },
                    requiresOpenaiAuth: false,
                  },
                }),
              ),
            );

            assert.strictEqual(status.auth.status, "authenticated");
            assert.strictEqual(status.auth.label, "ChatGPT Enterprise Subscription");
          }),
      );

      it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: null,
                  requiresOpenaiAuth: true,
                },
              }),
            ),
          );

          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.auth.status, "unauthenticated");
          assert.strictEqual(
            status.message,
            "Codex CLI is not authenticated. Run `codex login` and try again.",
          );
        }),
      );

      it.effect(
        "returns ready with unknown auth when app-server does not require OpenAI auth",
        () =>
          Effect.gen(function* () {
            const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
              Effect.succeed(
                makeCodexProbeSnapshot({
                  account: {
                    account: null,
                    requiresOpenaiAuth: false,
                  },
                }),
              ),
            );

            assert.strictEqual(status.status, "ready");
            assert.strictEqual(status.auth.status, "unknown");
          }),
      );

      it.effect("returns an api key label for codex api key auth", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: { type: "apiKey" },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "apiKey");
          assert.strictEqual(status.auth.label, "OpenAI API Key");
        }),
      );

      it.effect("returns an Amazon Bedrock label for codex Bedrock auth", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: {
                  account: { type: "amazonBedrock" },
                  requiresOpenaiAuth: false,
                },
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "amazonBedrock");
          assert.strictEqual(status.auth.label, "Amazon Bedrock");
        }),
      );

      it.effect("returns unavailable when codex is missing", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.fail(
              new CodexErrors.CodexAppServerSpawnError({
                command: "codex app-server",
                cause: new Error("spawn codex ENOENT"),
              }),
            ),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(
            status.message,
            "Codex CLI (`codex`) is not installed or not on PATH.",
          );
        }),
      );

      it.effect("closes the app-server probe scope when provider status times out", () =>
        Effect.gen(function* () {
          const killCalls = yield* Ref.make(0);
          const statusFiber = yield* checkCodexProviderStatus(defaultCodexSettings).pipe(
            Effect.provide(hangingScopedSpawnerLayer(killCalls)),
            Effect.forkChild,
          );

          yield* Effect.yieldNow;
          yield* TestClock.adjust("11 seconds");
          yield* Effect.yieldNow;

          const status = yield* Fiber.join(statusFiber);
          assert.strictEqual(status.status, "error");
          assert.strictEqual(
            status.message,
            "Timed out while checking Codex app-server provider status.",
          );
          assert.strictEqual(yield* Ref.get(killCalls), 1);
        }),
      );
    });

    describe("ProviderRegistryLive", () => {
      it("treats equal provider snapshots as unchanged", () => {
        const providers = [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-03-25T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "warning",
            enabled: true,
            installed: true,
            auth: { status: "unknown" },
            checkedAt: "2026-03-25T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ] as const satisfies ReadonlyArray<ServerProvider>;

        assert.strictEqual(haveProvidersChanged(providers, [...providers]), false);
      });

      it("preserves previously discovered provider models when a refresh returns none", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("external_provider"),
          driver: ProviderDriverKind.make("externalDriver"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                  booleanDescriptor("fastMode", "Fast Mode"),
                  booleanDescriptor("thinking", "Thinking"),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(previousProvider, refreshedProvider).models, [
          ...previousProvider.models,
        ]);
      });

      it("replaces Codex models when an instance crosses the cloud/local boundary", () => {
        const cloudProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "chatgpt" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "1.0.0",
          models: [
            {
              slug: "gpt-5.6-sol",
              name: "GPT-5.6 Sol",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const localProvider = {
          ...cloudProvider,
          auth: { status: "unknown", type: "local", label: "LM Studio / Codex OSS" },
          models: [
            {
              slug: "local-model",
              name: "Local Model",
              isCustom: false,
              capabilities: null,
            },
          ],
        } as const satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(cloudProvider, localProvider).models, [
          ...localProvider.models,
        ]);
        assert.deepStrictEqual(mergeProviderSnapshot(localProvider, cloudProvider).models, [
          ...cloudProvider.models,
        ]);

        const nativeProvider = {
          ...cloudProvider,
          modelCatalogSource: "native",
          models: [
            {
              slug: "gpt-6.3-astra",
              name: "GPT-6.3-Astra",
              isCustom: false,
              capabilities: null,
            },
          ],
        } as const satisfies ServerProvider;
        assert.deepStrictEqual(
          mergeProviderSnapshot(cloudProvider, nativeProvider).models,
          nativeProvider.models,
        );
        assert.deepStrictEqual(
          mergeProviderSnapshot(nativeProvider, {
            ...cloudProvider,
            checkedAt: "2026-04-14T00:00:01.000Z",
          }).models,
          cloudProvider.models,
        );
        assert.deepStrictEqual(
          mergeProviderSnapshot(nativeProvider, cloudProvider),
          nativeProvider,
        );
        assert.deepStrictEqual(
          mergeProviderSnapshot(nativeProvider, {
            ...cloudProvider,
            checkedAt: "2026-04-13T23:59:59.000Z",
          }),
          nativeProvider,
        );
      });

      it("treats every LM Studio refresh inventory as authoritative", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("lmstudio"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "unknown", type: "local", label: "LM Studio / Codex OSS" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "1.0.0",
          models: [
            {
              slug: "local/removed-model",
              name: "Removed Model",
              isCustom: false,
              capabilities: null,
            },
            {
              slug: "local/retained-model",
              name: "Retained Model",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [
            {
              slug: "local/retained-model",
              name: "Retained Model (refreshed)",
              isCustom: false,
              capabilities: null,
            },
          ],
        } as const satisfies ServerProvider;
        const unavailableProvider = {
          ...refreshedProvider,
          status: "error",
          checkedAt: "2026-04-14T00:02:00.000Z",
          models: [],
          message: "LM Studio did not answer.",
        } as const satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(previousProvider, refreshedProvider).models, [
          ...refreshedProvider.models,
        ]);
        assert.deepStrictEqual(
          mergeProviderSnapshot(refreshedProvider, unavailableProvider).models,
          [],
        );
      });

      it("retains cached conclusive auth for bounded inconclusive startup probes", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "chatgpt", email: "safe@example.com" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "0.133.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const inconclusiveProvider = {
          ...previousProvider,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-04-14T00:05:00.000Z",
          message: CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE,
          probeDiagnostics: {
            attemptCount: 1,
            consecutiveInconclusiveCount: 1,
            lastOutcome: "inconclusive",
            lastStartedAt: "2026-04-14T00:04:56.000Z",
            lastFinishedAt: "2026-04-14T00:05:00.000Z",
            lastDurationMs: 4_000,
            periodicIntervalMs: 300_000,
            periodicPhaseOffsetMs: 42_000,
            nextScheduledAt: "2026-04-14T00:10:42.000Z",
          },
        } as const satisfies ServerProvider;

        const retained = mergeProviderSnapshot(previousProvider, inconclusiveProvider);
        assert.strictEqual(retained.status, "ready");
        assert.deepStrictEqual(retained.auth, previousProvider.auth);
        assert.strictEqual(retained.checkedAt, previousProvider.checkedAt);
        assert.isUndefined(retained.message);
        assert.strictEqual(retained.probeDiagnostics?.lastOutcome, "inconclusive");
        assert.strictEqual(retained.probeDiagnostics?.consecutiveInconclusiveCount, 1);

        // The direct refresh result and the provider change stream can deliver
        // the exact same observation. It must not consume another allowance.
        const duplicate = mergeProviderSnapshot(retained, inconclusiveProvider);
        assert.strictEqual(duplicate.probeDiagnostics?.consecutiveInconclusiveCount, 1);

        const reorderedSchedulelessDuplicate = mergeProviderSnapshot(retained, {
          ...inconclusiveProvider,
          probeDiagnostics: {
            ...inconclusiveProvider.probeDiagnostics,
            nextScheduledAt: null,
          },
        });
        assert.strictEqual(
          reorderedSchedulelessDuplicate.probeDiagnostics?.nextScheduledAt,
          inconclusiveProvider.probeDiagnostics.nextScheduledAt,
        );

        const conclusiveScheduledProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:20:00.000Z",
          probeDiagnostics: {
            attemptCount: 3,
            consecutiveInconclusiveCount: 0,
            lastOutcome: "ready",
            lastStartedAt: "2026-04-14T00:19:50.000Z",
            lastFinishedAt: "2026-04-14T00:20:00.000Z",
            lastDurationMs: 10_000,
            periodicIntervalMs: 300_000,
            periodicPhaseOffsetMs: 42_000,
            nextScheduledAt: "2026-04-14T00:30:42.000Z",
          },
        } as const satisfies ServerProvider;
        const reorderedEarlierSchedule = mergeProviderSnapshot(conclusiveScheduledProvider, {
          ...conclusiveScheduledProvider,
          probeDiagnostics: {
            ...conclusiveScheduledProvider.probeDiagnostics,
            nextScheduledAt: "2026-04-14T00:25:42.000Z",
          },
        });
        assert.strictEqual(
          reorderedEarlierSchedule.probeDiagnostics?.nextScheduledAt,
          conclusiveScheduledProvider.probeDiagnostics.nextScheduledAt,
        );

        const retainedAfterSecond = mergeProviderSnapshot(duplicate, {
          ...inconclusiveProvider,
          probeDiagnostics: {
            ...inconclusiveProvider.probeDiagnostics,
            attemptCount: 2,
            consecutiveInconclusiveCount: 2,
            lastStartedAt: "2026-04-14T00:09:56.000Z",
            lastFinishedAt: "2026-04-14T00:10:00.000Z",
          },
        });
        assert.strictEqual(retainedAfterSecond.status, "ready");
        assert.strictEqual(retainedAfterSecond.probeDiagnostics?.consecutiveInconclusiveCount, 2);

        // A delayed direct/stream observation from the first attempt must not
        // look like a provider-scope reset or manufacture a third failure.
        const retainedAfterStaleObservation = mergeProviderSnapshot(
          retainedAfterSecond,
          inconclusiveProvider,
        );
        assert.strictEqual(retainedAfterStaleObservation.status, "ready");
        assert.strictEqual(
          retainedAfterStaleObservation.probeDiagnostics?.consecutiveInconclusiveCount,
          2,
        );

        const hydratedAfterRestart = hydrateCachedProvider({
          cachedProvider: retainedAfterSecond,
          fallbackProvider: {
            ...previousProvider,
            probeDiagnostics: {
              attemptCount: 0,
              consecutiveInconclusiveCount: 0,
              lastOutcome: "pending",
              lastStartedAt: null,
              lastFinishedAt: null,
              lastDurationMs: null,
              periodicIntervalMs: 300_000,
              periodicPhaseOffsetMs: 77_000,
              nextScheduledAt: null,
            },
          },
        });
        assert.strictEqual(hydratedAfterRestart.probeDiagnostics?.consecutiveInconclusiveCount, 2);
        assert.strictEqual(hydratedAfterRestart.probeDiagnostics?.periodicPhaseOffsetMs, 77_000);
        assert.isNull(hydratedAfterRestart.probeDiagnostics?.nextScheduledAt);

        // Rebuilding the backend/provider resets its local attempt counter.
        // The cached streak must carry across that reset so the next timeout is
        // still the third failure rather than another first failure.
        const degraded = mergeProviderSnapshot(hydratedAfterRestart, {
          ...inconclusiveProvider,
          probeDiagnostics: {
            ...inconclusiveProvider.probeDiagnostics,
            attemptCount: 1,
            consecutiveInconclusiveCount: 1,
            lastStartedAt: "2026-04-14T00:14:56.000Z",
            lastFinishedAt: "2026-04-14T00:15:00.000Z",
          },
        });
        assert.strictEqual(degraded.status, "warning");
        assert.strictEqual(degraded.auth.status, "unknown");
        assert.strictEqual(degraded.message, CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE);
        assert.strictEqual(degraded.probeDiagnostics?.consecutiveInconclusiveCount, 3);

        const recovered = mergeProviderSnapshot(degraded, {
          ...previousProvider,
          checkedAt: "2026-04-14T00:20:00.000Z",
          probeDiagnostics: {
            ...inconclusiveProvider.probeDiagnostics,
            attemptCount: 2,
            consecutiveInconclusiveCount: 0,
            lastOutcome: "ready",
            lastStartedAt: "2026-04-14T00:19:59.000Z",
            lastFinishedAt: "2026-04-14T00:20:00.000Z",
          },
        });
        assert.strictEqual(recovered.status, "ready");
        assert.strictEqual(recovered.probeDiagnostics?.consecutiveInconclusiveCount, 0);
      });

      it("keeps Codex OSS and cloud model catalogs isolated across an inconclusive probe", () => {
        // Club Code isolates LM Studio's authoritative `/v1/models` inventory
        // from the static cloud catalog. Inconclusive retention republishes the
        // previous auth identity, so the isolation rule must keep reading the
        // raw incoming snapshot or a cloud rebuild would contaminate the local
        // model list.
        const localProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "local" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "0.133.0",
          models: [
            {
              slug: "qwen3-coder-local",
              name: "Qwen3 Coder (local)",
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const inconclusiveCloudProvider = {
          ...localProvider,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-04-14T00:05:00.000Z",
          message: CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE,
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
          probeDiagnostics: {
            attemptCount: 1,
            consecutiveInconclusiveCount: 1,
            lastOutcome: "inconclusive",
            lastStartedAt: "2026-04-14T00:04:56.000Z",
            lastFinishedAt: "2026-04-14T00:05:00.000Z",
            lastDurationMs: 4_000,
            periodicIntervalMs: 300_000,
            periodicPhaseOffsetMs: 42_000,
            nextScheduledAt: "2026-04-14T00:10:42.000Z",
          },
        } as const satisfies ServerProvider;

        const merged = mergeProviderSnapshot(localProvider, inconclusiveCloudProvider);

        assert.deepStrictEqual(
          merged.models.map((model) => model.slug),
          ["gpt-5.4"],
        );
      });

      it("preserves event-sourced account rate limits when a refresh omits them", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: {
            status: "authenticated",
            type: "max",
            email: "operator@example.test",
          },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [],
          slashCommands: [],
          skills: [],
          accountRateLimits: {
            rateLimits: { primary: { windowDurationMins: 300, resetsAt: 1782274800 } },
            checkedAt: "2026-04-14T00:00:00.000Z",
          },
        } as const satisfies ServerProvider;
        // The normal Claude health probe does not run the explicit usage poll,
        // so its refreshed snapshot carries no accountRateLimits.
        const { accountRateLimits: _omitted, ...withoutRateLimits } = previousProvider;
        const refreshedProvider = {
          ...withoutRateLimits,
          checkedAt: "2026-04-14T00:05:00.000Z",
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).accountRateLimits,
          previousProvider.accountRateLimits,
        );
      });

      it("merges a Claude event into keyed windows without re-dating paid facts", () => {
        const polledAt = "2026-04-14T00:00:00.000Z";
        const eventAt = "2026-04-14T00:11:00.000Z";
        const polledProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "max", email: "me@example.test" },
          checkedAt: polledAt,
          version: "2.1.216",
          models: [],
          slashCommands: [],
          skills: [],
          accountRateLimits: {
            rateLimits: {
              limitId: "claude",
              primary: { usedPercent: 20, checkedAt: polledAt },
              secondary: { usedPercent: 40, checkedAt: polledAt },
            },
            rateLimitsByLimitId: {
              claude: {
                limitId: "claude",
                primary: { usedPercent: 20, checkedAt: polledAt },
                secondary: { usedPercent: 40, checkedAt: polledAt },
              },
            },
            paidUsage: {
              status: "enabled",
              used: "12",
              limit: "50",
              currency: "USD",
              checkedAt: polledAt,
            },
            checkedAt: polledAt,
          },
        } as const satisfies ServerProvider;

        const merged = mergeProviderAccountRateLimitWindow(polledProvider, {
          slot: "primary",
          window: { usedPercent: 55, windowDurationMins: 300 },
          checkedAt: eventAt,
        });

        assert.strictEqual(
          merged.accountRateLimits?.rateLimitsByLimitId?.claude?.primary?.usedPercent,
          55,
        );
        assert.strictEqual(
          merged.accountRateLimits?.rateLimitsByLimitId?.claude?.primary?.checkedAt,
          eventAt,
        );
        assert.strictEqual(
          merged.accountRateLimits?.rateLimitsByLimitId?.claude?.secondary?.checkedAt,
          polledAt,
        );
        assert.strictEqual(merged.accountRateLimits?.paidUsage?.checkedAt, polledAt);
        assert.strictEqual(merged.accountRateLimits?.checkedAt, eventAt);
      });

      it("clears Claude account usage across logout or observable account churn", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: {
            status: "authenticated",
            type: "claude.ai",
            email: "old@example.test",
          },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [],
          slashCommands: [],
          skills: [],
          accountRateLimits: {
            rateLimits: { primary: { usedPercent: 88, windowDurationMins: 300 } },
            paidUsage: {
              status: "enabled",
              used: "12",
              limit: "50",
              currency: "USD",
            },
            checkedAt: "2026-04-14T00:00:00.000Z",
          },
        } as const satisfies ServerProvider;
        const { accountRateLimits: _omitted, ...withoutRateLimits } = previousProvider;

        assert.strictEqual(
          mergeProviderSnapshot(previousProvider, {
            ...withoutRateLimits,
            auth: { status: "unauthenticated", type: "claude.ai" },
          }).accountRateLimits,
          undefined,
        );
        assert.strictEqual(
          mergeProviderSnapshot(previousProvider, {
            ...withoutRateLimits,
            auth: {
              status: "authenticated",
              type: "claude.ai",
              email: "new@example.test",
            },
          }).accountRateLimits,
          undefined,
        );
        assert.strictEqual(
          mergeProviderSnapshot(previousProvider, {
            ...withoutRateLimits,
            auth: {
              status: "authenticated",
              type: "claude.ai",
            },
          }).accountRateLimits,
          undefined,
        );
      });

      it("lets a refresh that reports account rate limits override the previous ones", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [],
          slashCommands: [],
          skills: [],
          accountRateLimits: {
            rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } },
            checkedAt: "2026-04-14T00:00:00.000Z",
          },
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:05:00.000Z",
          accountRateLimits: {
            rateLimits: { primary: { usedPercent: 80, windowDurationMins: 300 } },
            checkedAt: "2026-04-14T00:05:00.000Z",
          },
        } as const satisfies ServerProvider;

        assert.deepStrictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).accountRateLimits,
          refreshedProvider.accountRateLimits,
        );
      });

      it("does not preserve stale Codex account rate limits when a refresh omits them", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated", type: "chatgpt", email: "old@example.test" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [],
          slashCommands: [],
          skills: [],
          accountRateLimits: {
            rateLimits: { primary: { usedPercent: 88, windowDurationMins: 300 } },
            rateLimitResetCredits: { availableCount: 1 },
            checkedAt: "2026-04-14T00:00:00.000Z",
          },
        } as const satisfies ServerProvider;
        const { accountRateLimits: _omitted, ...withoutRateLimits } = previousProvider;
        const refreshedProvider = {
          ...withoutRateLimits,
          auth: { status: "authenticated", type: "chatgpt", email: "new@example.test" },
          checkedAt: "2026-04-14T00:05:00.000Z",
        } as const satisfies ServerProvider;

        assert.strictEqual(
          mergeProviderSnapshot(previousProvider, refreshedProvider).accountRateLimits,
          undefined,
        );
      });

      it("fills missing capabilities from the previous provider snapshot", () => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make("external_provider"),
          driver: ProviderDriverKind.make("externalDriver"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                  booleanDescriptor("fastMode", "Fast Mode"),
                  booleanDescriptor("thinking", "Thinking"),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...previousProvider,
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [],
              }),
            },
          ],
        } satisfies ServerProvider;

        assert.deepStrictEqual(mergeProviderSnapshot(previousProvider, refreshedProvider).models, [
          ...previousProvider.models,
        ]);
      });

      it("persists merged provider snapshots for the providers that were refreshed", () => {
        const previousProviders = [
          {
            instanceId: ProviderInstanceId.make("external_provider"),
            driver: ProviderDriverKind.make("externalDriver"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: "2026.04.09-f2b0fcd",
            models: [
              {
                slug: "claude-opus-4-6",
                name: "Opus 4.6",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    selectDescriptor("reasoning", "Reasoning", [
                      { id: "high", label: "High", isDefault: true },
                    ]),
                    booleanDescriptor("fastMode", "Fast Mode"),
                    booleanDescriptor("thinking", "Thinking"),
                  ],
                }),
              },
            ],
            slashCommands: [],
            skills: [],
          },
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ] as const satisfies ReadonlyArray<ServerProvider>;
        const refreshedExternalProvider = {
          ...previousProviders[0],
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;

        const mergedProviders = mergeProviderSnapshots(previousProviders, [
          refreshedExternalProvider,
        ]);
        const persistedProviders = selectProvidersByKind(
          mergedProviders,
          new Set([ProviderDriverKind.make("externalDriver")]),
        );

        assert.deepStrictEqual(persistedProviders, [
          {
            ...refreshedExternalProvider,
            models: [...previousProviders[0].models],
          },
        ]);
      });

      it.effect("persists the merged snapshot when a live update has empty models", () =>
        Effect.gen(function* () {
          const externalDriver = ProviderDriverKind.make("externalDriver");
          const externalInstanceId = ProviderInstanceId.make("external_provider");
          const initialProvider = {
            instanceId: externalInstanceId,
            driver: externalDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-14T00:00:00.000Z",
            version: "2026.04.09-f2b0fcd",
            models: [
              {
                slug: "claude-opus-4-6",
                name: "Opus 4.6",
                isCustom: false,
                capabilities: createModelCapabilities({
                  optionDescriptors: [
                    selectDescriptor("reasoning", "Reasoning", [
                      { id: "high", label: "High", isDefault: true },
                    ]),
                  ],
                }),
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const refreshedProvider = {
            ...initialProvider,
            checkedAt: "2026-04-14T00:01:00.000Z",
            models: [],
          } satisfies ServerProvider;
          const changes = yield* PubSub.unbounded<ServerProvider>();
          const instance = {
            instanceId: externalInstanceId,
            driverKind: externalDriver,
            continuationIdentity: {
              driverKind: externalDriver,
              continuationKey: "externalDriver:instance:external_provider",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: externalDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(initialProvider),
              refresh: Effect.succeed(refreshedProvider),
              streamChanges: Stream.fromPubSub(changes),
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === externalInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-merged-persist-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const config = yield* ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: externalInstanceId,
            });

            assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
              ...initialProvider.models,
            ]);
            yield* PubSub.publish(changes, refreshedProvider);

            let cachedProvider = yield* readProviderStatusCache(filePath);
            for (
              let attempt = 0;
              attempt < 50 && cachedProvider?.checkedAt !== refreshedProvider.checkedAt;
              attempt += 1
            ) {
              yield* TestClock.adjust("10 millis");
              yield* Effect.yieldNow;
              cachedProvider = yield* readProviderStatusCache(filePath);
            }

            assert.deepStrictEqual(cachedProvider, {
              ...refreshedProvider,
              models: [...initialProvider.models],
            });
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("bounds initial provider refresh concurrency across instances", () =>
        Effect.gen(function* () {
          const externalDriver = ProviderDriverKind.make("externalDriver");
          const activeRefreshes = yield* Ref.make(0);
          const maxActiveRefreshes = yield* Ref.make(0);
          const startedRefreshes = yield* Ref.make(0);
          const boundReached = yield* Deferred.make<void>();
          const releaseRefreshes = yield* Deferred.make<void>();
          const instances = Array.from({ length: 5 }, (_, index) => {
            const instanceId = ProviderInstanceId.make(`external_provider_${index}`);
            const provider = {
              instanceId,
              driver: externalDriver,
              status: "ready",
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-04-14T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerProvider;
            const refresh = Effect.gen(function* () {
              const active = yield* Ref.updateAndGet(activeRefreshes, (count) => count + 1);
              yield* Ref.update(maxActiveRefreshes, (maximum) => Math.max(maximum, active));
              const started = yield* Ref.updateAndGet(startedRefreshes, (count) => count + 1);
              if (started === INITIAL_PROVIDER_REFRESH_CONCURRENCY) {
                yield* Deferred.succeed(boundReached, undefined).pipe(Effect.ignore);
              }
              yield* Deferred.await(releaseRefreshes);
              return provider;
            }).pipe(Effect.ensuring(Ref.update(activeRefreshes, (count) => count - 1)));

            return {
              instanceId,
              driverKind: externalDriver,
              continuationIdentity: {
                driverKind: externalDriver,
                continuationKey: `externalDriver:instance:${instanceId}`,
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                  provider: externalDriver,
                  packageName: null,
                }),
                getSnapshot: Effect.succeed(provider),
                refresh,
                streamChanges: Stream.empty,
              },
              adapter: {} as ProviderInstance["adapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;
          });
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const buildFiber = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-bounded-initial-refresh-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope), Effect.forkChild);

          yield* Deferred.await(boundReached);
          yield* Effect.yieldNow;
          assert.strictEqual(
            yield* Ref.get(maxActiveRefreshes),
            INITIAL_PROVIDER_REFRESH_CONCURRENCY,
          );
          assert.strictEqual(
            yield* Ref.get(startedRefreshes),
            INITIAL_PROVIDER_REFRESH_CONCURRENCY,
          );

          yield* Deferred.succeed(releaseRefreshes, undefined);
          yield* Fiber.join(buildFiber);
          assert.strictEqual(yield* Ref.get(startedRefreshes), instances.length);
        }),
      );

      it.effect("refreshes the native catalog and retains cache on failure", () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const cachedProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:00:00.000Z",
            version: "0.170.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const nativeProvider: ServerProvider = {
            ...cachedProvider,
            checkedAt: "2026-04-29T10:00:02.000Z",
            modelCatalogSource: "native",
            models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
          };
          const automaticProvider = { ...cachedProvider, checkedAt: "2026-04-29T10:00:01.000Z" };
          const nativeCatalogAvailable = yield* Ref.make(false);
          const providerChanges = yield* PubSub.unbounded<ServerProvider>();
          const automaticWriteStarted = yield* Deferred.make<void>();
          const releaseAutomaticWrite = yield* Deferred.make<void>();
          const nativeRefreshRequested = yield* Deferred.make<void>();
          const usageRefreshedProvider = {
            ...cachedProvider,
            accountRateLimits: {
              rateLimits: {
                primary: {
                  usedPercent: 20,
                  windowDurationMins: 300,
                  resetsAt: 1_780_000_000,
                },
              },
              checkedAt: "2026-04-29T10:01:00.000Z",
            },
          } as const satisfies ServerProvider;
          const instance = {
            instanceId: codexInstanceId,
            driverKind: codexDriver,
            continuationIdentity: {
              driverKind: codexDriver,
              continuationKey: "codex:instance:codex",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: codexDriver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(cachedProvider),
              refresh: Effect.die(new Error("simulated refresh failure")),
              refreshExplicit: Ref.get(nativeCatalogAvailable).pipe(
                Effect.flatMap((available) =>
                  available
                    ? Deferred.succeed(nativeRefreshRequested, undefined).pipe(
                        Effect.as(nativeProvider),
                      )
                    : Effect.die(new Error("probe failed")),
                ),
              ),
              refreshAccountUsage: () => Effect.succeed(usageRefreshedProvider),
              streamChanges: Stream.fromPubSub(providerChanges),
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          });
          const files = yield* FileSystem.FileSystem;
          const pausedCacheWrites = Layer.succeed(FileSystem.FileSystem, {
            ...files,
            writeFileString: (path, contents, options) =>
              (contents.includes(automaticProvider.checkedAt)
                ? Deferred.succeed(automaticWriteStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseAutomaticWrite)),
                  )
                : Effect.void
              ).pipe(Effect.andThen(files.writeFileString(path, contents, options))),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(pausedCacheWrites),
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-refresh-failure-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const config = yield* ServerConfig;
            const cachePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: codexInstanceId,
            });

            assert.deepStrictEqual(yield* registry.getProviders, [cachedProvider]);
            assert.deepStrictEqual(yield* registry.refresh(codexDriver), [cachedProvider]);
            assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
              cachedProvider,
            ]);
            assert.deepStrictEqual(yield* registry.refreshInstanceAccountUsage(codexInstanceId), [
              usageRefreshedProvider,
            ]);
            yield* Ref.set(nativeCatalogAvailable, true);
            const published = yield* registry.streamChanges.pipe(
              Stream.take(2),
              Stream.runCollect,
              Effect.forkChild,
            );
            yield* PubSub.publish(providerChanges, automaticProvider);
            yield* Deferred.await(automaticWriteStarted);
            const refreshed = yield* registry.refresh(codexDriver).pipe(Effect.forkChild);
            yield* Deferred.await(nativeRefreshRequested);
            for (let tick = 0; tick < 8; tick += 1) yield* Effect.yieldNow;
            assert.deepStrictEqual(yield* registry.getProviders, [automaticProvider]);
            yield* Deferred.succeed(releaseAutomaticWrite, undefined);
            assert.deepStrictEqual(yield* Fiber.join(refreshed), [nativeProvider]);
            assert.deepStrictEqual(yield* Fiber.join(published), [
              [automaticProvider],
              [nativeProvider],
            ]);
            assert.deepStrictEqual(yield* readProviderStatusCache(cachePath), nativeProvider);
            assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
              nativeProvider,
            ]);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("keeps consuming registry changes after one sync fails", () =>
        Effect.gen(function* () {
          const codexDriver = ProviderDriverKind.make("codex");
          const codexInstanceId = ProviderInstanceId.make("codex");
          const claudeDriver = ProviderDriverKind.make("claudeAgent");
          const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
          const codexProvider = {
            instanceId: codexInstanceId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const claudeProvider = {
            instanceId: claudeInstanceId,
            driver: claudeDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-04-29T10:01:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const makeInstance = (provider: ServerProvider): ProviderInstance => ({
            instanceId: provider.instanceId,
            driverKind: provider.driver,
            continuationIdentity: {
              driverKind: provider.driver,
              continuationKey: `${provider.driver}:instance:${provider.instanceId}`,
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
                provider: provider.driver,
                packageName: null,
              }),
              getSnapshot: Effect.succeed(provider),
              refresh: Effect.succeed(provider),
              streamChanges: Stream.empty,
            },
            adapter: {} as ProviderInstance["adapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          });
          const codexInstance = makeInstance(codexProvider);
          const claudeInstance = makeInstance(claudeProvider);
          const changes = yield* PubSub.unbounded<void>();
          const instancesRef = yield* Ref.make<ReadonlyArray<ProviderInstance>>([codexInstance]);
          const failNextList = yield* Ref.make(false);
          const wait = () => Effect.yieldNow;
          const instanceRegistryLayer = Layer.succeed(ProviderInstanceRegistry, {
            getInstance: (instanceId) =>
              Ref.get(instancesRef).pipe(
                Effect.map((instances) =>
                  instances.find((instance) => instance.instanceId === instanceId),
                ),
              ),
            listInstances: Effect.gen(function* () {
              const shouldFail = yield* Ref.get(failNextList);
              if (shouldFail) {
                yield* Ref.set(failNextList, false);
                return yield* Effect.die(new Error("simulated registry list failure"));
              }
              return yield* Ref.get(instancesRef);
            }),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(changes),
            subscribeChanges: PubSub.subscribe(changes),
          });
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistryLive.pipe(
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-sync-failure-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            assert.deepStrictEqual(yield* registry.getProviders, [codexProvider]);

            yield* Ref.set(failNextList, true);
            yield* PubSub.publish(changes, undefined);

            yield* Ref.set(instancesRef, [codexInstance, claudeInstance]);
            yield* PubSub.publish(changes, undefined);

            let providers = yield* registry.getProviders;
            for (
              let attempt = 0;
              attempt < 50 &&
              !providers.some((provider) => provider.instanceId === claudeInstanceId);
              attempt += 1
            ) {
              yield* wait();
              providers = yield* registry.getProviders;
            }

            assert.deepStrictEqual(
              providers.map((provider) => provider.instanceId).toSorted(),
              [codexInstanceId, claudeInstanceId].toSorted(),
            );
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      // If the aggregator's `syncLiveSources` breaks — the
      // `codex_personal`-never-probes bug we are guarding against — that
      // snapshot never lands in `getProviders` and the assertions below fail.
      it.effect("propagates Codex probe failures to the aggregator at boot", () =>
        Effect.gen(function* () {
          const missingBinary = `t3code_codex_missing_`;
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providers: {
                  // Disable every built-in probe that would otherwise spawn
                  // on the CI host. `enabled: false` short-circuits each
                  // driver's probe *before* it touches the spawner, so the
                  // test environment stays isolated from the dev
                  // machine's PATH.
                  codex: { enabled: false },
                  claudeAgent: { enabled: false },
                },
                // `providerInstances` keys are branded `ProviderInstanceId`;
                // the branded index signature rejects plain string literals
                // at the TS level even though the runtime schema happily
                // accepts + decodes them. Cast the patch to `unknown` so
                // the `Schema.decodeSync` below does the real validation.
                providerInstances: {
                  // Matches the shape the user had in `.t3/dev/settings.json`
                  // when the bug was reported: a custom enabled Codex instance
                  // pointing at a binary the server has to actually spawn.
                  codex_personal: {
                    driver: "codex",
                    displayName: "Codex Personal",
                    enabled: true,
                    config: {
                      binaryPath: missingBinary,
                      homePath: `/tmp/${missingBinary}_home`,
                    },
                  },
                } as unknown as ContractServerSettings["providerInstances"],
              }),
            ),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const providerRegistryLayer = ProviderRegistryLive.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
            Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(TestHttpClientLive),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            Layer.provideMerge(OpenCodeRuntimeLive),
            Layer.provideMerge(failingSpawnerLayer("spawn codex ENOENT")),
          );
          const runtimeServices = yield* Layer.build(providerRegistryLayer).pipe(
            Scope.provide(scope),
          );

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const providers = yield* registry.getProviders;
            const codexPersonal = providers.find(
              (provider) => provider.instanceId === "codex_personal",
            );
            assert.notStrictEqual(
              codexPersonal,
              undefined,
              `Expected the aggregator to know about codex_personal; instead saw: ${providers
                .map((provider) => provider.instanceId)
                .join(", ")}`,
            );
            assert.strictEqual(
              codexPersonal?.status,
              "error",
              "A Codex probe failure should surface as 'error' in the aggregator",
            );
            assert.strictEqual(codexPersonal?.installed, false);
            assert.strictEqual(
              codexPersonal?.message,
              "Codex CLI (`codex`) is not installed or not on PATH.",
            );
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      // Guards the second half of the reported bug: changing
      // `providers.codex.binaryPath` in settings must tear down the live
      // instance and rebuild it so a fresh probe runs with the new binary.
      // This test drives the real settings stream → registry reconcile →
      // aggregator sync pipeline and asserts that `getProviders` reflects
      // the new probe's outcome. If `syncLiveSources` stops awaiting the
      // rebuilt instance's refresh (previous bug mode), the aggregator
      // keeps the old snapshot and this test fails.
      //
      it.effect("re-probes when settings change the codex binaryPath", () =>
        Effect.gen(function* () {
          const firstMissing = `t3code_codex_first_`;
          const secondMissing = `t3code_codex_second_`;
          const reprobeModel = "settings-reprobe-marker";
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providers: {
                  codex: { enabled: true, binaryPath: firstMissing },
                  claudeAgent: { enabled: false },
                },
              }),
            ),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const providerRegistryLayer = ProviderRegistryLive.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
            Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(TestHttpClientLive),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            Layer.provideMerge(OpenCodeRuntimeLive),
            // `it.live` does not inherit layers from the outer `it.layer`
            // wrapper, so provide `NodeServices.layer` inline. This is the
            // same real `ChildProcessSpawner` + `FileSystem` + `Path`
            // services that production uses.
            Layer.provideMerge(NodeServices.layer),
          );
          const runtimeServices = yield* Layer.build(providerRegistryLayer).pipe(
            Scope.provide(scope),
          );
          const runtimeServicesWithMutator = runtimeServices as unknown as Context.Context<
            ProviderRegistry | ProviderInstanceRegistryMutator
          >;

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            // Boot-time probe: the default codex instance is enabled with
            // `firstMissing`, so the real spawner yields ENOENT and the
            // snapshot should be `status: "error"` / `installed: false`.
            const initialProviders = yield* registry.getProviders;
            const initialCodex = initialProviders.find(
              (provider) => provider.instanceId === "codex",
            );
            assert.strictEqual(initialCodex?.status, "error");
            assert.strictEqual(initialCodex?.installed, false);
            assert.strictEqual(
              initialCodex?.models.some((model) => model.slug === reprobeModel),
              false,
            );
            yield* Effect.yieldNow;
            yield* TestClock.adjust("1 millis");
            yield* Effect.yieldNow;

            // Drive a settings change. The Hydration layer's
            // `SettingsWatcherLive` consumes this via `streamChanges`,
            // calls `reconcile`, which rebuilds the codex instance (the
            // envelope changed because `binaryPath` differs → `entryEqual`
            // is false). The registry's `Stream.runForEach(
            // instanceRegistry.streamChanges, () => syncLiveSources)`
            // fires `syncLiveSources`, which subscribes + awaits a fresh
            // refresh on the rebuilt instance.
            const nextSettings = yield* serverSettings.updateSettings({
              providers: {
                codex: {
                  enabled: true,
                  binaryPath: secondMissing,
                  customModels: [reprobeModel],
                },
              },
            });
            const mutator = yield* ProviderInstanceRegistryMutator;
            yield* mutator.reconcile(deriveProviderInstanceConfigMap(nextSettings));

            // Poll with TestClock until the rebuilt probe reflects settings
            // from the new instance. The replacement binary is still missing,
            // but custom models are projected into error snapshots, so this
            // proves the aggregator no longer holds the initial snapshot.
            const refreshed = yield* Effect.gen(function* () {
              for (let attempts = 0; attempts < 120; attempts += 1) {
                const providers = yield* registry.getProviders;
                const codex = providers.find((provider) => provider.instanceId === "codex");
                if (
                  codex?.models.some((model) => model.slug === reprobeModel && model.isCustom) ===
                  true
                ) {
                  return providers;
                }
                yield* TestClock.adjust("50 millis");
                yield* Effect.yieldNow;
                if (process.platform === "win32") {
                  // The probe intentionally uses the real process spawner to
                  // observe ENOENT. Advancing TestClock cannot advance libuv's
                  // Windows process callback, so give that callback a bounded
                  // slice of wall time under the fully parallel CI workload.
                  yield* Effect.promise(
                    () => new Promise<void>((resolve) => setTimeout(resolve, 25)),
                  );
                }
              }
              return yield* registry.getProviders;
            });

            const reprobedCodex = refreshed.find((provider) => provider.instanceId === "codex");
            assert.strictEqual(reprobedCodex?.status, "error");
            assert.strictEqual(reprobedCodex?.installed, false);
            assert.strictEqual(
              reprobedCodex?.models.some((model) => model.slug === reprobeModel && model.isCustom),
              true,
              "Expected a fresh probe after settings change, got the stale snapshot",
            );
          }).pipe(Effect.provide(runtimeServicesWithMutator));
        }),
      );

      it.effect("includes unavailable instance snapshots in getProviders", () =>
        Effect.gen(function* () {
          const serverSettings = yield* makeMutableServerSettingsService(
            decodeServerSettings(
              deepMerge(encodedDefaultServerSettings, {
                providers: {
                  codex: { enabled: false },
                  claudeAgent: { enabled: false },
                },
                providerInstances: {
                  ghost_main: {
                    driver: "ghostDriver",
                    displayName: "A fork-only driver we don't ship",
                    enabled: false,
                    config: { arbitrary: "payload" },
                  },
                } as unknown as ContractServerSettings["providerInstances"],
              }),
            ),
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const providerRegistryLayer = ProviderRegistryLive.pipe(
            Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
            Layer.provideMerge(Layer.succeed(ServerSettingsService, serverSettings)),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-",
              }),
            ),
            Layer.provideMerge(TestHttpClientLive),
            Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
            Layer.provideMerge(OpenCodeRuntimeLive),
            Layer.provideMerge(NodeServices.layer),
          );
          const runtimeServices = yield* Layer.build(providerRegistryLayer).pipe(
            Scope.provide(scope),
          );

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry;
            const providers = yield* registry.getProviders;
            const ghost = providers.find((provider) => provider.instanceId === "ghost_main");

            assert.notStrictEqual(ghost, undefined);
            assert.strictEqual(ghost?.driver, "ghostDriver");
            assert.strictEqual(ghost?.availability, "unavailable");
            assert.match(ghost?.unavailableReason ?? "", /ghostDriver/);
          }).pipe(Effect.provide(runtimeServices));
        }),
      );

      it.effect("skips codex probes entirely when the provider is disabled", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(disabledCodexSettings).pipe(
            Effect.provide(failingSpawnerLayer("spawn codex ENOENT")),
          );
          assert.strictEqual(status.enabled, false);
          assert.strictEqual(status.status, "disabled");
          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.message, "Codex is disabled in Club Code settings.");
        }),
      );
    });

    describe("checkCodexCliProviderStatus", () => {
      it("classifies only the bounded login-status timeout as inconclusive", () => {
        const timeoutSnapshot = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "0.133.0",
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-04-10T00:00:00.000Z",
          message: CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE,
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;

        assert.isTrue(isCodexCliLoginStatusProbeInconclusive(timeoutSnapshot));
        assert.isFalse(
          isCodexCliLoginStatusProbeInconclusive({
            ...timeoutSnapshot,
            status: "error",
            auth: { status: "unauthenticated" },
            message: "Codex CLI is not authenticated.",
          }),
        );
      });

      it.effect(
        "does not run cloud login checks or advertise configured models in Codex OSS mode",
        () =>
          Effect.gen(function* () {
            const { layer, commands } = recordingMockSpawnerLayer((args) => {
              assert.deepStrictEqual(args, ["--version"]);
              return { stdout: "codex-cli 0.133.0\n", stderr: "", code: 0 };
            });
            const status = yield* checkCodexCliProviderStatus(
              decodeCodexSettings({
                ossMode: true,
                customModels: ["local-model"],
              }),
            ).pipe(Effect.provide(layer));

            assert.deepStrictEqual(
              commands.map((command) => command.args),
              [["--version"]],
            );
            assert.strictEqual(status.status, "warning");
            assert.strictEqual(status.auth.status, "unknown");
            assert.strictEqual(status.auth.type, "local");
            assert.deepStrictEqual(status.models, []);
          }),
      );

      describe("checkCodexOssProviderStatus", () => {
        const lmStudioClient = (chatModel: string) =>
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/api/v1/models")
                  ? Response.json({
                      models: [
                        {
                          type: "llm",
                          key: chatModel,
                          display_name: "Local Chat Model",
                          loaded_instances: [{ id: chatModel }],
                        },
                        {
                          type: "embedding",
                          key: "local/embedder",
                          display_name: "Local Embedder",
                          loaded_instances: [{ id: "local/embedder" }],
                        },
                      ],
                    })
                  : Response.json({ data: [{ id: chatModel }, { id: "local/embedder" }] }),
              ),
            ),
          );

        // Regression: a status probe that starts `codex app-server` blocks on
        // Codex's one-time state-DB index for a fresh shadow home, times out,
        // and hides every LM Studio model. Only `--version` may be spawned.
        it.effect("lists LM Studio chat models without starting codex app-server", () =>
          Effect.gen(function* () {
            const { layer, commands } = recordingMockSpawnerLayer(() => ({
              stdout: "codex-cli 0.166.0\n",
              stderr: "",
              code: 0,
            }));
            const status = yield* checkCodexOssProviderStatus(
              decodeCodexSettings({ ossMode: true, customModels: ["cloud-only-model"] }),
              lmStudioClient("local/chat-model"),
            ).pipe(Effect.provide(layer));

            assert.deepStrictEqual(
              commands.map((command) => command.args),
              [["--version"]],
            );
            assert.strictEqual(status.status, "ready");
            assert.strictEqual(status.version, "0.166.0");
            assert.strictEqual(status.auth.type, "local");
            assert.deepStrictEqual(
              status.models.map((model) => model.slug),
              ["local/chat-model"],
            );
          }),
        );

        it.effect("reports an offline LM Studio server without listing models", () =>
          Effect.gen(function* () {
            const status = yield* Effect.gen(function* () {
              const offlineClient = yield* HttpClient.HttpClient;
              return yield* checkCodexOssProviderStatus(
                decodeCodexSettings({ ossMode: true }),
                offlineClient,
              );
            }).pipe(
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.Fetch, () =>
                Promise.reject(new TypeError("connect ECONNREFUSED 127.0.0.1:1234")),
              ),
              Effect.provide(
                mockSpawnerLayer(() => ({ stdout: "codex-cli 0.166.0\n", stderr: "", code: 0 })),
              ),
            );

            assert.strictEqual(status.status, "error");
            assert.match(status.message ?? "", /LM Studio did not answer/);
            assert.deepStrictEqual(status.models, []);
          }),
        );

        it.effect("keeps a failed Codex CLI as an error even when LM Studio is ready", () =>
          Effect.gen(function* () {
            const status = yield* checkCodexOssProviderStatus(
              decodeCodexSettings({ ossMode: true }),
              lmStudioClient("local/chat-model"),
            ).pipe(
              Effect.provide(
                mockSpawnerLayer(() => ({ stdout: "", stderr: "broken install\n", code: 1 })),
              ),
            );

            assert.strictEqual(status.status, "error");
            assert.deepStrictEqual(status.models, []);
          }),
        );
      });

      it.effect("uses the Codex CLI login status path for lightweight provider status", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexCliProviderStatus(defaultCodexSettings).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") {
                  return { stdout: "codex-cli 0.133.0\n", stderr: "", code: 0 };
                }
                if (joined === "login status") {
                  return { stdout: "", stderr: "Logged in using ChatGPT\n", code: 0 };
                }
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, "0.133.0");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "chatgpt");
          assert.strictEqual(status.auth.label, "ChatGPT Subscription");
          assert.deepStrictEqual(
            status.models.map((model) => model.slug),
            [
              "gpt-6-astra",
              "gpt-6.1-sol",
              "gpt-6-sol",
              "gpt-6-luna",
              "gpt-5.6-sol",
              "gpt-5.6-terra",
              "gpt-5.6-luna",
              "gpt-5.5",
              "gpt-5.4",
              "gpt-5.4-mini",
              "gpt-5.3-codex-spark",
            ],
          );
          const reasoningDescriptor = (slug: string) => {
            const descriptor = status.models
              .find((model) => model.slug === slug)
              ?.capabilities?.optionDescriptors?.find(
                (candidate) => candidate.id === "reasoningEffort",
              );
            if (!descriptor || descriptor.type !== "select") {
              throw new Error(`Missing reasoning descriptor for ${slug}`);
            }
            return descriptor;
          };
          const hasFastMode = (slug: string) =>
            status.models
              .find((model) => model.slug === slug)
              ?.capabilities?.optionDescriptors?.some(
                (descriptor) => descriptor.id === "fastMode" && descriptor.type === "boolean",
              ) === true;

          assert.deepStrictEqual(
            reasoningDescriptor("gpt-5.6-sol").options.map((option) => option.id),
            ["low", "medium", "high", "xhigh", "max", "ultra"],
          );
          assert.strictEqual(reasoningDescriptor("gpt-5.6-sol").currentValue, "low");
          assert.deepStrictEqual(
            reasoningDescriptor("gpt-5.6-terra").options.map((option) => option.id),
            ["low", "medium", "high", "xhigh", "max", "ultra"],
          );
          assert.strictEqual(reasoningDescriptor("gpt-5.6-terra").currentValue, "medium");
          assert.deepStrictEqual(
            reasoningDescriptor("gpt-5.6-luna").options.map((option) => option.id),
            ["low", "medium", "high", "xhigh", "max"],
          );
          assert.strictEqual(reasoningDescriptor("gpt-5.6-luna").currentValue, "medium");
          assert.strictEqual(hasFastMode("gpt-5.6-sol"), true);
          assert.strictEqual(hasFastMode("gpt-5.6-terra"), true);
          assert.strictEqual(hasFastMode("gpt-5.6-luna"), true);
          assert.deepStrictEqual(status.skills, []);
        }),
      );

      it.effect("adds the Codex auth email from the local auth token metadata", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafecode-codex-auth-email-",
          });
          const authPath = path.join(homePath, "auth.json");
          yield* fileSystem.writeFileString(
            authPath,
            encodeUnknownJsonString({
              auth_mode: "chatgpt",
              tokens: {
                id_token: makeUnsignedJwt({
                  email: "codex-user@example.com",
                  email_verified: true,
                }),
              },
            }),
          );
          yield* fileSystem.chmod(authPath, 0o600);

          const status = yield* checkCodexCliProviderStatus(decodeCodexSettings({ homePath })).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") {
                  return { stdout: "codex-cli 0.133.0\n", stderr: "", code: 0 };
                }
                if (joined === "login status") {
                  return { stdout: "Logged in using ChatGPT\n", stderr: "", code: 0 };
                }
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "chatgpt");
          assert.strictEqual(status.auth.label, "ChatGPT Subscription");
          assert.strictEqual(status.auth.email, "codex-user@example.com");
        }),
      );

      it.effect("adds redacted Codex account usage from the upstream ChatGPT usage endpoint", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafecode-codex-rate-limits-",
          });
          const authPath = path.join(homePath, "auth.json");
          yield* fileSystem.writeFileString(
            authPath,
            encodeUnknownJsonString({
              auth_mode: "chatgpt",
              tokens: {
                id_token: makeUnsignedJwt({
                  email: "codex-user@example.com",
                  "https://api.openai.com/auth": {
                    chatgpt_account_id: "account-id",
                    chatgpt_account_is_fedramp: true,
                  },
                }),
                access_token: "access-token",
                refresh_token: "refresh-token",
                account_id: "account-id",
              },
            }),
          );
          yield* fileSystem.chmod(authPath, 0o600);

          const originalFetch = globalThis.fetch;
          const seenHeaders: Array<Record<string, string>> = [];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              globalThis.fetch = originalFetch;
            }),
          );
          globalThis.fetch = (async (
            _input: Parameters<typeof fetch>[0],
            init: Parameters<typeof fetch>[1],
          ) => {
            seenHeaders.push(init?.headers as Record<string, string>);
            return Response.json({
              plan_type: "pro",
              rate_limit: {
                primary_window: {
                  used_percent: 25,
                  limit_window_seconds: 18_000,
                  reset_at: 1_780_000_000,
                },
                secondary_window: {
                  used_percent: 75,
                  limit_window_seconds: 604_800,
                  reset_at: 1_780_100_000,
                },
              },
              credits: {
                has_credits: true,
                // Unlimited credit bucket plus a finite spend control: the
                // effective paid status must remain capped/enabled.
                unlimited: true,
                balance: "9.99",
              },
              spend_control_reached: true,
              individual_limit: {
                limit: "100.00",
                remaining_percent: 0,
                resets_at: 1_780_200_000,
                used: "100.00",
              },
              rate_limit_reset_credits: {
                available_count: 2,
                credits: [
                  {
                    id: "credit-1",
                    reset_type: "codex_rate_limits",
                    status: "available",
                    granted_at: 1_780_000_010,
                    expires_at: 1_780_100_010,
                    title: "Rate limit reset",
                    description: "Reset Codex usage windows.",
                  },
                ],
              },
              additional_rate_limits: [
                {
                  limit_name: "Spark",
                  metered_feature: "codex_bengalfox",
                  rate_limit: {
                    primary_window: {
                      used_percent: 10,
                      limit_window_seconds: 3_600,
                      reset_at: 1_780_000_100,
                    },
                  },
                },
              ],
            });
          }) as typeof fetch;

          const status = yield* checkCodexCliProviderStatus(decodeCodexSettings({ homePath })).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") {
                  return { stdout: "codex-cli 0.134.0\n", stderr: "", code: 0 };
                }
                if (joined === "login status") {
                  return { stdout: "Logged in using ChatGPT\n", stderr: "", code: 0 };
                }
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          );

          assert.strictEqual(seenHeaders[0]?.authorization, "Bearer access-token");
          assert.strictEqual(seenHeaders[0]?.["ChatGPT-Account-ID"], "account-id");
          assert.strictEqual(seenHeaders[0]?.["X-OpenAI-Fedramp"], "true");
          assert.strictEqual(status.accountRateLimits?.rateLimits.planType, "pro");
          assert.strictEqual(status.accountRateLimits?.rateLimits.primary?.windowDurationMins, 300);
          assert.strictEqual(status.accountRateLimits?.rateLimits.secondary?.usedPercent, 75);
          assert.strictEqual(status.accountRateLimits?.rateLimits.spendControlReached, true);
          assert.deepStrictEqual(status.accountRateLimits?.rateLimits.individualLimit, {
            limit: "100.00",
            remainingPercent: 0,
            resetsAt: 1_780_200_000,
            used: "100.00",
          });
          const paidCheckedAt = status.accountRateLimits?.checkedAt;
          assert.isDefined(paidCheckedAt);
          assert.deepStrictEqual(status.accountRateLimits?.paidUsage, {
            status: "enabled",
            checkedAt: paidCheckedAt,
            balance: "9.99",
            used: "100.00",
            limit: "100.00",
            utilizationPercent: 100,
            remainingPercent: 0,
            resetsAt: 1_780_200_000,
          });
          assert.strictEqual(status.accountRateLimits?.rateLimitResetCredits?.availableCount, 2);
          assert.deepStrictEqual(status.accountRateLimits?.rateLimitResetCredits?.credits, [
            {
              id: "credit-1",
              resetType: "codexRateLimits",
              status: "available",
              grantedAt: 1_780_000_010,
              expiresAt: 1_780_100_010,
              title: "Rate limit reset",
              description: "Reset Codex usage windows.",
            },
          ]);
          assert.strictEqual(
            status.accountRateLimits?.rateLimitsByLimitId?.codex_bengalfox?.primary
              ?.windowDurationMins,
            60,
          );
          const encodedStatus = encodeUnknownJsonString(status);
          assert.strictEqual(encodedStatus.includes("access-token"), false);
          assert.strictEqual(encodedStatus.includes("refresh-token"), false);
          assert.strictEqual(encodedStatus.includes("account-id"), false);
        }),
      );

      it.effect("ignores Codex auth metadata when the auth file is a symlink", () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homePath = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "cafecode-codex-auth-symlink-home-",
          });
          const targetPath = path.join(
            yield* fileSystem.makeTempDirectoryScoped({
              prefix: "cafecode-codex-auth-symlink-target-",
            }),
            "auth.json",
          );
          yield* fileSystem.writeFileString(
            targetPath,
            encodeUnknownJsonString({
              auth_mode: "chatgpt",
              tokens: {
                id_token: makeUnsignedJwt({
                  email: "unsafe-symlink@example.com",
                  email_verified: true,
                }),
              },
            }),
          );
          yield* fileSystem.symlink(targetPath, path.join(homePath, "auth.json"));

          const status = yield* checkCodexCliProviderStatus(decodeCodexSettings({ homePath })).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") {
                  return { stdout: "codex-cli 0.133.0\n", stderr: "", code: 0 };
                }
                if (joined === "login status") {
                  return { stdout: "Logged in using ChatGPT\n", stderr: "", code: 0 };
                }
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          );

          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.email, undefined);
        }),
      );

      it.effect("passes the effective CODEX_HOME to every Codex CLI status command", () =>
        Effect.gen(function* () {
          const { layer, commands } = recordingMockSpawnerLayer((args) => {
            const joined = args.join(" ");
            if (joined === "--version") {
              return { stdout: "codex-cli 0.133.0\n", stderr: "", code: 0 };
            }
            if (joined === "login status") {
              return { stdout: "Logged in using ChatGPT\n", stderr: "", code: 0 };
            }
            throw new Error(`Unexpected args: ${joined}`);
          });
          const homePath = "/tmp/cafecode-codex-status-home";

          const status = yield* checkCodexCliProviderStatus(decodeCodexSettings({ homePath })).pipe(
            Effect.provide(layer),
          );

          assert.strictEqual(status.status, "ready");
          assert.deepStrictEqual(
            commands.map((command) => command.args.join(" ")),
            ["--version", "login status"],
          );
          assert.deepStrictEqual(
            commands.map((command) => command.env?.CODEX_HOME),
            [homePath, homePath],
          );
        }),
      );

      it.effect("returns unauthenticated when Codex CLI reports not logged in", () =>
        Effect.gen(function* () {
          const status = yield* checkCodexCliProviderStatus(defaultCodexSettings).pipe(
            Effect.provide(
              mockSpawnerLayer((args) => {
                const joined = args.join(" ");
                if (joined === "--version") {
                  return { stdout: "codex-cli 0.133.0\n", stderr: "", code: 0 };
                }
                if (joined === "login status") {
                  return { stdout: "", stderr: "Not logged in\n", code: 1 };
                }
                throw new Error(`Unexpected args: ${joined}`);
              }),
            ),
          );

          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, "0.133.0");
          assert.strictEqual(status.auth.status, "unauthenticated");
          assert.strictEqual(
            status.message,
            "Codex CLI is not authenticated. Run `codex login` and try again.",
          );
        }),
      );
    });

    // ── checkClaudeProviderStatus tests ──────────────────────────

    describe("checkClaudeProviderStatus", () => {
      for (const version of ["2.1.322", "2.1.326", "2.1.327", "2.1.328"]) {
        it.effect(`checks the secure MCP transport version boundary (${version})`, () =>
          Effect.gen(function* () {
            const status = yield* checkClaudeProviderStatus(
              defaultClaudeSettings,
              claudeCapabilities(),
            );
            const supported = version === "2.1.327" || version === "2.1.328";
            assert.equal(status.status, supported ? "ready" : "error");
            if (!supported) assert.match(status.message ?? "", /Upgrade Claude Code to v2\.1\.327/);
          }).pipe(
            Effect.provide(
              mockSpawnerLayer(() => ({ stdout: `${version}\n`, stderr: "", code: 0 })),
            ),
          ),
        );
      }
      it.effect("returns ready when claude is installed and authenticated", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.auth.status, "authenticated");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("reports needs-login when the adapter has observed a Claude auth failure", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
            undefined,
            Effect.succeed(true),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.auth.status, "unauthenticated");
          assert.include(String(status.message), "/login");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.198\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it("maps Claude models across version gates without provider probes", () => {
        const cases = [
          {
            version: "2.1.110",
            slugs: [] as Array<string>,
            upgrade:
              "Claude Code v2.1.110 is too old for Claude Opus 5.5. Upgrade to v2.1.280 or newer to access it.",
          },
          { version: "2.1.111", slugs: ["claude-opus-4-7"] },
          { version: "2.1.154", slugs: ["claude-opus-4-7", "claude-opus-4-8"] },
          { version: "2.1.170", slugs: ["claude-opus-4-7", "claude-opus-4-8", "claude-fable-5"] },
          {
            version: "2.1.197",
            slugs: ["claude-opus-4-7", "claude-opus-4-8", "claude-fable-5", "claude-sonnet-5"],
          },
          {
            version: "2.1.218",
            slugs: ["claude-opus-4-7", "claude-opus-4-8", "claude-fable-5", "claude-sonnet-5"],
            upgrade:
              "Claude Code v2.1.218 is too old for Claude Opus 5.5. Upgrade to v2.1.280 or newer to access it.",
          },
          {
            version: "2.1.219",
            slugs: [
              "claude-opus-5",
              "claude-opus-4-7",
              "claude-opus-4-8",
              "claude-fable-5",
              "claude-sonnet-5",
            ],
          },
          {
            version: "2.1.257",
            slugs: [
              "claude-fable-5-1",
              "claude-opus-5",
              "claude-opus-4-7",
              "claude-opus-4-8",
              "claude-fable-5",
              "claude-sonnet-5",
            ],
          },
          {
            version: "2.1.280",
            slugs: [
              "claude-opus-5-5",
              "claude-fable-5-1",
              "claude-opus-5",
              "claude-opus-4-7",
              "claude-opus-4-8",
              "claude-fable-5",
              "claude-sonnet-5",
            ],
          },
          {
            version: "2.1.284",
            slugs: [
              "claude-opus-5-5",
              "claude-fable-5-1",
              "claude-sonnet-5-5",
              "claude-opus-5",
              "claude-opus-4-7",
              "claude-opus-4-8",
              "claude-fable-5",
              "claude-sonnet-5",
            ],
          },
          {
            version: "2.1.303",
            slugs: [
              "claude-opus-5-5",
              "claude-fable-5-1",
              "claude-sonnet-5-5",
              "claude-haiku-5-5",
              "claude-opus-5",
              "claude-opus-4-7",
              "claude-opus-4-8",
              "claude-fable-5",
              "claude-sonnet-5",
            ],
            upgrade:
              "Claude Code v2.1.303 is too old for Claude Fable 5.2. Upgrade to v2.1.321 or newer to access it.",
          },
          {
            version: "2.1.321",
            slugs: [
              "claude-opus-5-5",
              "claude-fable-5-2",
              "claude-fable-5-1",
              "claude-sonnet-5-5",
              "claude-haiku-5-5",
              "claude-opus-5",
              "claude-opus-4-7",
              "claude-opus-4-8",
              "claude-fable-5",
              "claude-sonnet-5",
            ],
          },
        ];
        const gatedSlugs = [
          "claude-opus-5-5",
          "claude-fable-5-2",
          "claude-fable-5-1",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
          "claude-opus-5",
          "claude-opus-4-7",
          "claude-opus-4-8",
          "claude-fable-5",
          "claude-sonnet-5",
        ];

        for (const testCase of cases) {
          const models = getBuiltInClaudeModelsForVersion(testCase.version);
          for (const slug of gatedSlugs) {
            assert.strictEqual(
              models.some((model) => model.slug === slug),
              testCase.slugs.includes(slug),
              `${testCase.version}: ${slug}`,
            );
          }
          if (testCase.upgrade) {
            assert.strictEqual(formatClaudeModelUpgradeMessage(testCase.version), testCase.upgrade);
          }
        }

        const opus47 = getBuiltInClaudeModelsForVersion("2.1.111").find(
          (model) => model.slug === "claude-opus-4-7",
        );
        const opus47Effort = opus47?.capabilities?.optionDescriptors?.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
        );
        assert.deepStrictEqual(
          opus47Effort?.type === "select"
            ? opus47Effort.options.find((option) => option.isDefault)
            : undefined,
          { id: "xhigh", label: "Extra High", isDefault: true },
        );

        const fable5 = getBuiltInClaudeModelsForVersion("2.1.170").find(
          (model) => model.slug === "claude-fable-5",
        );
        const fableContext = fable5?.capabilities?.optionDescriptors?.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
        );
        assert.deepStrictEqual(
          fableContext?.type === "select"
            ? fableContext.options.map((option) => option.id)
            : undefined,
          ["200k", "1m"],
        );

        const sonnet5 = getBuiltInClaudeModelsForVersion("2.1.197").find(
          (model) => model.slug === "claude-sonnet-5",
        );
        const sonnetEffort = sonnet5?.capabilities?.optionDescriptors?.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
        );
        assert.deepStrictEqual(
          sonnetEffort?.type === "select"
            ? sonnetEffort.options.map((option) => option.id)
            : undefined,
          ["low", "medium", "high", "xhigh", "max", "ultrathink"],
        );

        const opus5 = getBuiltInClaudeModelsForVersion("2.1.219").find(
          (model) => model.slug === "claude-opus-5",
        );
        const opus5Descriptors = opus5?.capabilities?.optionDescriptors ?? [];
        const opus5Effort = opus5Descriptors.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
        );
        assert.deepStrictEqual(
          opus5Effort?.type === "select"
            ? opus5Effort.options.map((option) => option.id)
            : undefined,
          ["low", "medium", "high", "xhigh", "max", "ultrathink"],
        );
        assert.strictEqual(
          opus5Descriptors.some(
            (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
          ),
          true,
        );
        const opus5Context = opus5Descriptors.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
        );
        assert.deepStrictEqual(
          opus5Effort?.type === "select"
            ? opus5Effort.options.find((option) => option.isDefault)
            : undefined,
          { id: "high", label: "High", isDefault: true },
        );
        assert.deepStrictEqual(
          opus5Context?.type === "select"
            ? opus5Context.options.map((option) => option.id)
            : undefined,
          ["200k", "1m"],
        );
        assert.equal(opus5Context?.currentValue, "200k");
        assert.equal(
          opus5Descriptors.some(
            (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
          ),
          true,
        );

        const fastModeSlugs = getBuiltInClaudeModelsForVersion("2.1.219")
          .filter((model) =>
            model.capabilities?.optionDescriptors?.some(
              (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
            ),
          )
          .map((model) => model.slug);
        assert.deepStrictEqual(fastModeSlugs, ["claude-opus-5", "claude-opus-4-8"]);

        // Fable 5.2 (Claude Code 2.1.321+) supports adaptive effort through
        // `max`, opt-in fast mode, and a 1M native context. Club defaults it to
        // High effort and the 200K budget like the other current models.
        const fable52 = getBuiltInClaudeModelsForVersion("2.1.322").find(
          (model) => model.slug === "claude-fable-5-2",
        );
        assert.strictEqual(fable52?.name, "Claude Fable 5.2");
        const fable52Descriptors = fable52?.capabilities?.optionDescriptors ?? [];
        const fable52Effort = fable52Descriptors.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "effort",
        );
        assert.deepStrictEqual(
          fable52Effort?.type === "select"
            ? fable52Effort.options.map((option) => option.id)
            : undefined,
          ["low", "medium", "high", "xhigh", "max", "ultrathink"],
        );
        assert.equal(fable52Effort?.currentValue, "high");
        const fable52Context = fable52Descriptors.find(
          (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
        );
        assert.equal(fable52Context?.currentValue, "200k");
        assert.strictEqual(
          fable52Descriptors.some(
            (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
          ),
          true,
        );
        // Fable 5.1 does not support fast mode upstream.
        const fable51 = getBuiltInClaudeModelsForVersion("2.1.322").find(
          (model) => model.slug === "claude-fable-5-1",
        );
        assert.strictEqual(
          fable51?.capabilities?.optionDescriptors?.some(
            (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
          ),
          false,
        );

        const latestSlugs = getBuiltInClaudeModelsForVersion("2.1.219").map((model) => model.slug);
        assert.strictEqual(
          new Set(latestSlugs).size,
          latestSlugs.length,
          "Claude catalog must not expose duplicate model entries",
        );
      });

      it("formats Claude subscription labels without probing the provider", () => {
        const cases = [
          { subscriptionType: "maxplan", expected: "Claude Max Subscription" },
          {
            subscriptionType: "Claude Max Subscription",
            expected: "Claude Max Subscription",
          },
          { subscriptionType: "Claude Max", expected: "Claude Max Subscription" },
        ];

        for (const testCase of cases) {
          assert.strictEqual(
            formatClaudeSubscriptionAuthLabel(testCase.subscriptionType),
            testCase.expected,
            testCase.subscriptionType,
          );
        }
      });

      it.effect("returns claude auth email from initialization result", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ email: "claude@example.com" }),
          );
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.email, "claude@example.com");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout:
                    '{"loggedIn":true,"authMethod":"claude.ai","account":{"email":"claude@example.com"}}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("runs Claude status probes with the configured Claude HOME", () => {
        const recorded = recordingMockSpawnerLayer((args) => {
          const joined = args.join(" ");
          if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
          if (joined === "auth status")
            return {
              stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
              stderr: "",
              code: 0,
            };
          throw new Error(`Unexpected args: ${joined}`);
        });

        return Effect.gen(function* () {
          const path = yield* Path.Path;
          const claudeHome = path.resolve("/tmp/t3code-claude-home");
          const status = yield* checkClaudeProviderStatus(
            {
              ...defaultClaudeSettings,
              homePath: claudeHome,
            },
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "ready");
          assert.deepStrictEqual(
            recorded.commands.map((command) => command.env?.HOME),
            [claudeHome],
          );
        }).pipe(Effect.provide(recorded.layer));
      });

      it.effect("includes probed claude slash commands in the provider snapshot", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              subscriptionType: "maxplan",
              slashCommands: [
                {
                  name: "review",
                  description: "Review a pull request",
                  input: { hint: "pr-or-branch" },
                },
              ],
            }),
          );

          assert.deepStrictEqual(status.slashCommands, [
            {
              name: "review",
              description: "Review a pull request",
              input: { hint: "pr-or-branch" },
            },
          ]);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("deduplicates probed claude slash commands by name", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              subscriptionType: "maxplan",
              slashCommands: [
                {
                  name: "ui",
                  description: "Explore and refine UI",
                },
                {
                  name: "ui",
                  input: { hint: "component-or-screen" },
                },
              ],
            }),
          );

          assert.deepStrictEqual(status.slashCommands, [
            {
              name: "ui",
              description: "Explore and refine UI",
              input: { hint: "component-or-screen" },
            },
          ]);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"claude.ai"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns an api key label for claude api key auth", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({ tokenSource: "ANTHROPIC_AUTH_TOKEN" }),
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.status, "authenticated");
          assert.strictEqual(status.auth.type, "apiKey");
          assert.strictEqual(status.auth.label, "Claude API Key");
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":true,"authMethod":"api-key"}\n',
                  stderr: "",
                  code: 0,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      it.effect("returns unavailable when claude is missing", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(
            status.message,
            "Claude Agent CLI (`claude`) is not installed or not on PATH.",
          );
        }).pipe(Effect.provide(failingSpawnerLayer("spawn claude ENOENT"))),
      );

      it.effect("returns error when version check fails with non-zero exit code", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, true);
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version")
                return {
                  stdout: "",
                  stderr: "Something went wrong",
                  code: 1,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );

      for (const version of ["2.1.326", "unparseable"]) {
        it.effect(
          `requires the secure transport upgrade when initialization is unavailable (${version})`,
          () =>
            Effect.gen(function* () {
              const status = yield* checkClaudeProviderStatus(
                defaultClaudeSettings,
                noClaudeCapabilities,
              );
              assert.strictEqual(status.status, "error");
              assert.strictEqual(status.auth.status, "unknown");
              assert.match(status.message ?? "", /Upgrade Claude Code to v2\.1\.327/);
            }).pipe(
              Effect.provide(
                mockSpawnerLayer(() => ({ stdout: `${version}\n`, stderr: "", code: 0 })),
              ),
            ),
        );
      }

      it.effect("returns warning when the Claude initialization result is unavailable", () =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            noClaudeCapabilities,
          );
          assert.strictEqual(status.status, "warning");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.auth.status, "unknown");
          assert.strictEqual(
            status.message,
            "Could not verify Claude authentication status from initialization result.",
          );
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "2.1.327\n", stderr: "", code: 0 };
              if (joined === "auth status")
                return {
                  stdout: '{"loggedIn":false}\n',
                  stderr: "",
                  code: 1,
                };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
      );
    });
  },
);
