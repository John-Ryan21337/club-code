import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import * as Schema from "effect/Schema";
import { describe, it } from "vitest";
import { ProviderInstanceId, ProviderItemId, ThreadId, TurnId } from "@cafecode/contracts";
import { CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT } from "@cafecode/shared/codexCompaction";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexRpc from "effect-codex-app-server/rpc";
import * as EffectCodexSchema from "effect-codex-app-server/schema";

import {
  CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
} from "../CodexDeveloperInstructions.ts";
import {
  buildCodexAppServerArgs,
  buildCodexActiveContextCompactionSteerError,
  buildCodexThreadSnapshotBackfillEvents,
  buildTurnStartParams,
  buildTurnSteerParams,
  CODEX_COMPLETED_AGENT_MESSAGE_LEDGER_LIMIT,
  CODEX_ULTRA_CACHING_COMPACT_PROMPT,
  claimCodexSnapshotBackfillWatcher,
  classifyCodexStderrLines,
  trimCodexThreadSnapshotForDecode,
  codexAggregateNotificationMethod,
  codexAggregateTurnHasUnfinishedChildren,
  codexChildConversationThreadIdsForTurn,
  codexElapsedDelayMilliseconds,
  codexElapsedDelayRemainingMilliseconds,
  codexTerminalSessionPatch,
  isRecoverableThreadResumeError,
  isCodexContextCompactionItemType,
  isCodexChildConversationWorkNotification,
  isCodexPrivateAccountNotification,
  isCodexUserMessageItemType,
  isTerminalCodexChildThreadReadError,
  makeCodexSessionRuntime,
  openCodexThread,
  readCodexExpectedActiveTurnMismatchActualTurnId,
  readCodexNotificationEmittedAtIso,
  readCodexNotificationRouteFields,
  readCodexSteerExpectedTurnMismatchActualTurnId,
  reconcileCodexCompletedAgentMessageNotifications,
  rememberCodexChildConversationTurns,
  resolveCodexThreadSettingsSessionModel,
  resolveCodexChildConversationNotification,
  shouldForwardCodexRootGoalNotification,
  selectCodexActiveSnapshotTurn,
  summarizeCodexAppServerChildProcesses,
  updateCodexChildConversationLiveness,
  updateCodexActiveContextCompactions,
  updateCodexPendingSteerProcessingFromNotification,
} from "./CodexSessionRuntime.ts";
const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

describe("Codex stderr classification", () => {
  it("omits realtime failure payloads and multiline signaling from the journal", () => {
    const first = classifyCodexStderrLines([
      "2026-09-19T06:00:00.000Z ERROR codex_core::realtime_conversation: failed: private-SDP",
      "a=ice-pwd:private-credential",
    ]);
    const next = classifyCodexStderrLines(
      [
        "more private audio diagnostics",
        "2026-09-19T06:00:01.000Z WARN codex_core::session: ordinary warning",
      ],
      first.suppressCommandFailureDetails,
    );
    assert.deepEqual(first.messages, [
      "Codex voice reported a diagnostic. Private details were omitted.",
    ]);
    assert.deepEqual(next.messages, [
      "2026-09-19T06:00:01.000Z WARN codex_core::session: ordinary warning",
    ]);
  });
  it("keeps one failed-command diagnostic and drops its copied output", () => {
    const firstChunk = classifyCodexStderrLines([
      "2026-08-11T06:35:00.905Z ERROR codex_core::tools::router: error=Exit code: 1",
      "Wall time: 0.2 seconds",
      "Output:",
      "first copied command-output line",
    ]);
    const secondChunk = classifyCodexStderrLines(
      [
        "second copied command-output line",
        "2026-08-11T06:35:01.000Z INFO codex_core::codex: turn completed",
        "plain stderr after the structured log",
      ],
      firstChunk.suppressCommandFailureDetails,
    );

    assert.deepEqual(firstChunk.messages, [
      "2026-08-11T06:35:00.905Z ERROR codex_core::tools::router: error=Exit code: 1",
    ]);
    assert.deepEqual(secondChunk.messages, ["plain stderr after the structured log"]);
    assert.equal(secondChunk.suppressCommandFailureDetails, false);
  });
});

describe("Codex notification emission timestamps", () => {
  it("accepts valid provider emission time and rejects malformed or future values", () => {
    const receivedAtMs = Date.parse("2026-07-14T08:00:00.000Z");
    assert.equal(
      readCodexNotificationEmittedAtIso(
        {
          method: "turn/started",
          params: {},
          emittedAtMs: Date.parse("2026-07-14T07:59:58.000Z"),
        },
        receivedAtMs,
      ),
      "2026-07-14T07:59:58.000Z",
    );
    assert.equal(
      readCodexNotificationEmittedAtIso(
        {
          method: "turn/started",
          params: {},
          emittedAtMs: Number.NaN,
        },
        receivedAtMs,
      ),
      undefined,
    );
    assert.equal(
      readCodexNotificationEmittedAtIso(
        {
          method: "turn/started",
          params: {},
          emittedAtMs: receivedAtMs + 5 * 60_000 + 1,
        },
        receivedAtMs,
      ),
      undefined,
    );
  });
});

describe("Codex completed-turn agent message reconciliation", () => {
  const itemCompleted = {
    method: "item/completed",
    params: {
      completedAtMs: 1_779_000_002_000,
      threadId: "provider-thread-1",
      turnId: "turn-1",
      item: {
        id: "message-final",
        type: "agentMessage",
        text: "Final response",
        phase: "final_answer",
      },
    } satisfies EffectCodexSchema.V2ItemCompletedNotification,
    emittedAtMs: 1_779_000_002_000,
  } as const;
  const turnCompleted = {
    method: "turn/completed",
    params: {
      threadId: "provider-thread-1",
      turn: {
        id: "turn-1",
        status: "completed",
        completedAt: 1_779_000_002,
        items: [
          {
            id: "message-earlier",
            type: "agentMessage",
            text: "Earlier response",
          },
          {
            id: "message-final",
            type: "agentMessage",
            text: "Final response",
            phase: "final_answer",
          },
          {
            id: "message-empty",
            type: "agentMessage",
            text: "   ",
          },
        ],
      },
    } satisfies EffectCodexSchema.V2TurnCompletedNotification,
    emittedAtMs: 1_779_000_002_000,
  } as const;

  it("surfaces the final non-empty turn item before terminal completion when item/completed was missed", () => {
    const result = reconcileCodexCompletedAgentMessageNotifications(
      new Map(),
      turnCompleted,
      1_779_000_003_000,
    );

    assert.deepStrictEqual(result.notifications, [itemCompleted, turnCompleted]);
    assert.equal(result.ledger.size, 1);
  });

  it("does not recreate an agent message whose item/completed notification already arrived", () => {
    const itemResult = reconcileCodexCompletedAgentMessageNotifications(
      new Map(),
      itemCompleted,
      1_779_000_002_000,
    );
    const turnResult = reconcileCodexCompletedAgentMessageNotifications(
      itemResult.ledger,
      turnCompleted,
      1_779_000_003_000,
    );

    assert.deepStrictEqual(itemResult.notifications, [itemCompleted]);
    assert.deepStrictEqual(turnResult.notifications, [turnCompleted]);
    assert.equal(turnResult.ledger.size, 1);
  });

  it("suppresses a late item/completed notification after terminal fallback emitted it", () => {
    const turnResult = reconcileCodexCompletedAgentMessageNotifications(
      new Map(),
      turnCompleted,
      1_779_000_003_000,
    );
    const lateItemResult = reconcileCodexCompletedAgentMessageNotifications(
      turnResult.ledger,
      itemCompleted,
      1_779_000_004_000,
    );

    assert.deepStrictEqual(lateItemResult.notifications, []);
    assert.equal(lateItemResult.ledger, turnResult.ledger);
  });

  it("does not promote partial agent output from a failed or interrupted turn to a final message", () => {
    for (const status of ["failed", "interrupted"] as const) {
      const terminal = {
        ...turnCompleted,
        params: {
          ...turnCompleted.params,
          turn: {
            ...turnCompleted.params.turn,
            status,
          },
        },
      };
      const result = reconcileCodexCompletedAgentMessageNotifications(
        new Map(),
        terminal,
        1_779_000_003_000,
      );

      assert.deepStrictEqual(result.notifications, [terminal]);
      assert.equal(result.ledger.size, 0);
    }
  });

  it("bounds opaque completion identities and does not share them with a fresh session ledger", () => {
    let ledger = new Map<string, true>();
    for (let index = 0; index <= CODEX_COMPLETED_AGENT_MESSAGE_LEDGER_LIMIT; index += 1) {
      const result = reconcileCodexCompletedAgentMessageNotifications(
        ledger,
        {
          ...itemCompleted,
          params: {
            ...itemCompleted.params,
            turnId: `turn-${index}`,
            item: {
              ...itemCompleted.params.item,
              id: `message-${index}`,
            },
          },
        },
        1_779_000_002_000 + index,
      );
      ledger = new Map(result.ledger);
    }

    assert.equal(ledger.size, CODEX_COMPLETED_AGENT_MESSAGE_LEDGER_LIMIT);
    assert.deepStrictEqual(
      reconcileCodexCompletedAgentMessageNotifications(new Map(), itemCompleted, 1_779_000_005_000)
        .notifications,
      [itemCompleted],
    );
  });
});

describe("buildCodexAppServerArgs", () => {
  it("uses plain app-server args until a transport fallback policy is active", () => {
    assert.deepStrictEqual(buildCodexAppServerArgs(undefined), ["app-server"]);
    assert.deepStrictEqual(buildCodexAppServerArgs({ responsesWebsockets: "auto" }), [
      "app-server",
    ]);
  });

  it.each([1, 16, 128])(
    "overrides both Codex worker limits for %i workers in every app-server mode",
    (limit) => {
      const subagentThreadLimitArgs = [
        "-c",
        `agents.max_concurrent_threads_per_session=${limit}`,
        "-c",
        `features.multi_agent_v2.max_concurrent_threads_per_session=${limit + 1}`,
      ];
      assert.deepStrictEqual(buildCodexAppServerArgs(undefined, false, limit), [
        "app-server",
        ...subagentThreadLimitArgs,
      ]);
      assert.deepStrictEqual(
        buildCodexAppServerArgs({ responsesWebsockets: "disabled" }, true, limit),
        [
          "--oss",
          "--local-provider",
          "lmstudio",
          "-c",
          'model_provider="lmstudio"',
          "app-server",
          ...subagentThreadLimitArgs,
        ],
      );
      assert.deepStrictEqual(
        buildCodexAppServerArgs({ responsesWebsockets: "disabled" }, false, limit).slice(-4),
        subagentThreadLimitArgs,
      );
    },
  );

  it("preserves Codex worker defaults when no session limit is selected", () => {
    for (const args of [
      buildCodexAppServerArgs(undefined),
      buildCodexAppServerArgs(undefined, true),
      buildCodexAppServerArgs({ responsesWebsockets: "disabled" }),
    ]) {
      assert.equal(
        args.some((arg) => arg.includes("max_concurrent_threads_per_session")),
        false,
      );
    }
  });

  it.each([0, -1, 129, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid worker limit %s before building launch arguments",
    (limit) => {
      assert.throws(() => buildCodexAppServerArgs(undefined, false, limit), RangeError);
    },
  );

  it("uses the Codex OSS transport for local LM Studio sessions", () => {
    assert.deepStrictEqual(buildCodexAppServerArgs({ responsesWebsockets: "disabled" }, true), [
      "--oss",
      "--local-provider",
      "lmstudio",
      "-c",
      'model_provider="lmstudio"',
      "app-server",
    ]);
  });

  it.each(["gcp", "amazon-bedrock", "amazon-bedrock-runtime"] as const)(
    "keeps native %s credentials and HTTPS when an OpenAI fallback policy exists",
    (modelProvider) => {
      assert.deepStrictEqual(
        buildCodexAppServerArgs({ responsesWebsockets: "disabled" }, false, 7, modelProvider),
        [
          "app-server",
          "-c",
          `model_provider="${modelProvider}"`,
          "-c",
          "agents.max_concurrent_threads_per_session=7",
          "-c",
          "features.multi_agent_v2.max_concurrent_threads_per_session=8",
        ],
      );
      assert.deepStrictEqual(buildCodexAppServerArgs(undefined, false, undefined, modelProvider), [
        "app-server",
        "-c",
        `model_provider="${modelProvider}"`,
      ]);
      assert.deepStrictEqual(buildCodexAppServerArgs(undefined, true, undefined, modelProvider), [
        "--oss",
        "--local-provider",
        "lmstudio",
        "-c",
        'model_provider="lmstudio"',
        "app-server",
      ]);
    },
  );

  it("uses a Cafe-scoped OpenAI provider when Responses WebSockets are disabled", () => {
    assert.deepStrictEqual(buildCodexAppServerArgs({ responsesWebsockets: "disabled" }), [
      "app-server",
      "-c",
      'model_provider="cafecode-openai-http"',
      "-c",
      'model_providers.cafecode-openai-http.name="OpenAI"',
      "-c",
      'model_providers.cafecode-openai-http.wire_api="responses"',
      "-c",
      "model_providers.cafecode-openai-http.requires_openai_auth=true",
      "-c",
      'model_providers.cafecode-openai-http.env_http_headers.OpenAI-Organization="OPENAI_ORGANIZATION"',
      "-c",
      'model_providers.cafecode-openai-http.env_http_headers.OpenAI-Project="OPENAI_PROJECT"',
      "-c",
      "model_providers.cafecode-openai-http.supports_websockets=false",
    ]);
  });
});

describe("codexTerminalSessionPatch", () => {
  it("keeps a prior failure message when a failed terminal outcome carries none", () => {
    // Codex can emit the failure text on an earlier `error` notification and then
    // close the turn with a message-less `failed` status. Omitting `lastError`
    // from the patch leaves that earlier message on the session.
    assert.deepStrictEqual(codexTerminalSessionPatch({ turnStatus: "failed" }), {
      status: "error",
      activeTurnId: undefined,
    });
  });

  it("clears a previous runtime error after a successful terminal outcome", () => {
    assert.deepStrictEqual(codexTerminalSessionPatch({ turnStatus: "completed" }), {
      status: "ready",
      activeTurnId: undefined,
      lastError: undefined,
    });
  });

  it("clears a previous runtime error for any non-failed terminal status", () => {
    assert.deepStrictEqual(
      codexTerminalSessionPatch({ turnStatus: "aborted", errorMessage: "stale failure" }),
      {
        status: "ready",
        activeTurnId: undefined,
        lastError: undefined,
      },
    );
  });

  it("keeps the current failure message after a failed terminal outcome", () => {
    assert.deepStrictEqual(
      codexTerminalSessionPatch({
        turnStatus: "failed",
        errorMessage: "current turn failed",
      }),
      {
        status: "error",
        activeTurnId: undefined,
        lastError: "current turn failed",
      },
    );
  });
});

describe("Codex thread settings reconciliation", () => {
  const notification = {
    threadId: "provider-thread-1",
    threadSettings: {
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.4",
          reasoning_effort: "ultra",
        },
      },
      cwd: "/workspace",
      effort: "ultra",
      model: "gpt-5.4",
      modelProvider: "openai",
      sandboxPolicy: { type: "workspaceWrite" },
    },
  } satisfies EffectCodexSchema.V2ThreadSettingsUpdatedNotification;

  it("accepts the authoritative model only for the current provider thread", () => {
    assert.equal(
      resolveCodexThreadSettingsSessionModel({
        currentProviderThreadId: "provider-thread-1",
        notification,
      }),
      "gpt-5.4",
    );
    assert.equal(
      resolveCodexThreadSettingsSessionModel({
        currentProviderThreadId: "provider-thread-child",
        notification,
      }),
      undefined,
    );
  });
});

describe("codex elapsed watchdog scheduling", () => {
  it("treats delay labels as elapsed deadlines instead of cumulative sleeps", () => {
    assert.equal(codexElapsedDelayMilliseconds("60 seconds"), 60_000);
    assert.equal(
      codexElapsedDelayRemainingMilliseconds({
        startedAtMs: 1_000,
        nowMs: 31_000,
        delay: "60 seconds",
      }),
      30_000,
    );
    assert.equal(
      codexElapsedDelayRemainingMilliseconds({
        startedAtMs: 1_000,
        nowMs: 90_000,
        delay: "60 seconds",
      }),
      0,
    );
  });

  it("allows only one snapshot backfill watcher per active turn", () => {
    const turnId = TurnId.make("turn-backfill");
    const [firstClaimed, afterFirstClaim] = claimCodexSnapshotBackfillWatcher(new Set(), turnId);
    const [duplicateClaimed, afterDuplicateClaim] = claimCodexSnapshotBackfillWatcher(
      afterFirstClaim,
      turnId,
    );

    assert.equal(firstClaimed, true);
    assert.equal(duplicateClaimed, false);
    assert.equal(afterDuplicateClaim, afterFirstClaim);
    assert.deepEqual([...afterDuplicateClaim], [String(turnId)]);
  });
});

describe("Codex child conversation routing", () => {
  it("keeps child errors out of primary runtime error state", () => {
    assert.equal(codexAggregateNotificationMethod("error", true), "codex.subagent/error");
    assert.equal(codexAggregateNotificationMethod("error", false), "error");
    assert.equal(codexAggregateNotificationMethod("item/completed", true), "item/completed");
  });

  it("routes multi-agent-v2 child output to the parent without forwarding child lifecycle", () => {
    const parentTurnId = TurnId.make("turn-parent");
    const routes = new Map<string, TurnId>();

    rememberCodexChildConversationTurns(
      routes,
      {
        method: "item/completed",
        params: {
          threadId: "thread-parent",
          turnId: "turn-parent",
          item: {
            type: "subAgentActivity",
            id: "subagent-activity-1",
            kind: "started",
            agentThreadId: "thread-child",
            agentPath: "/root/workers/audit",
          },
        },
      },
      parentTurnId,
      "thread-parent",
    );

    assert.equal(routes.get("thread-child"), parentTurnId);
    assert.deepStrictEqual(
      resolveCodexChildConversationNotification(
        routes,
        {
          method: "turn/started",
          params: {
            threadId: "thread-child",
            turn: {
              id: "turn-child",
              status: "inProgress",
            },
          },
        },
        "thread-parent",
      ),
      {
        parentTurnId,
        suppressLifecycle: true,
      },
    );
    assert.deepStrictEqual(
      resolveCodexChildConversationNotification(
        routes,
        {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-child",
            turnId: "turn-child",
            itemId: "message-child",
            delta: "progress",
          },
        },
        "thread-parent",
      ),
      {
        parentTurnId,
        suppressLifecycle: false,
      },
    );
    assert.deepStrictEqual(
      resolveCodexChildConversationNotification(
        routes,
        {
          method: "guardianWarning",
          params: {
            threadId: "thread-child",
            message: "Automatic approval review denied the requested action.",
          },
        },
        "thread-parent",
      ),
      {
        parentTurnId,
        suppressLifecycle: false,
      },
    );
    assert.deepStrictEqual(
      resolveCodexChildConversationNotification(
        routes,
        {
          method: "thread/environment/disconnected",
          params: {
            threadId: "thread-child",
            environmentId: "local",
          },
        },
        "thread-parent",
      ),
      {
        parentTurnId,
        suppressLifecycle: true,
      },
    );
    assert.deepStrictEqual(
      resolveCodexChildConversationNotification(
        routes,
        {
          method: "thread/goal/updated",
          params: {
            threadId: "thread-child",
            goal: {
              threadId: "thread-child",
              objective: "Child objective",
              status: "active",
              tokenBudget: null,
              tokensUsed: 0,
              timeUsedSeconds: 0,
              createdAt: 1,
              updatedAt: 1,
            },
          },
        },
        "thread-parent",
      ),
      {
        parentTurnId,
        suppressLifecycle: true,
      },
    );
  });

  it("forwards goal notifications only from the root provider thread", () => {
    const rootGoal = {
      method: "thread/goal/cleared",
      params: { threadId: "thread-parent" },
    } as const;
    const childGoal = {
      method: "thread/goal/cleared",
      params: { threadId: "thread-child" },
    } as const;

    assert.equal(shouldForwardCodexRootGoalNotification(rootGoal, "thread-parent"), true);
    assert.equal(shouldForwardCodexRootGoalNotification(childGoal, "thread-parent"), false);
    assert.equal(shouldForwardCodexRootGoalNotification(rootGoal, undefined), false);
    assert.equal(
      shouldForwardCodexRootGoalNotification(
        {
          method: "item/completed",
          params: { threadId: "thread-child" },
        },
        "thread-parent",
      ),
      true,
    );
  });

  it("keeps nested subagent output on the original visible parent turn", () => {
    const parentTurnId = TurnId.make("turn-parent");
    const routes = new Map<string, TurnId>([["thread-child", parentTurnId]]);
    const nestedActivity = {
      method: "item/completed",
      params: {
        threadId: "thread-child",
        turnId: "turn-child",
        item: {
          type: "subAgentActivity",
          id: "subagent-activity-2",
          kind: "started",
          agentThreadId: "thread-grandchild",
          agentPath: "/root/workers/nested-audit",
        },
      },
    };
    const childRoute = resolveCodexChildConversationNotification(routes, nestedActivity);

    rememberCodexChildConversationTurns(
      routes,
      nestedActivity,
      childRoute?.parentTurnId ?? TurnId.make("turn-child"),
      "thread-parent",
    );

    assert.equal(routes.get("thread-grandchild"), parentTurnId);
  });

  it("does not reverse-route the primary thread when a child interacts with root", () => {
    const parentTurnId = TurnId.make("turn-parent");
    const routes = new Map<string, TurnId>([
      ["thread-child", parentTurnId],
      // Reproduce the poisoned state created by the older implementation so
      // the regression also proves that processing later activity heals it.
      ["thread-parent", TurnId.make("turn-stale")],
    ]);

    rememberCodexChildConversationTurns(
      routes,
      {
        method: "item/completed",
        params: {
          threadId: "thread-child",
          turnId: "turn-child",
          item: {
            type: "subAgentActivity",
            id: "subagent-activity-to-root",
            kind: "interacted",
            agentThreadId: "thread-parent",
            agentPath: "/root",
          },
        },
      },
      parentTurnId,
      "thread-parent",
    );

    assert.equal(routes.has("thread-parent"), false);
    assert.equal(routes.get("thread-child"), parentTurnId);
    assert.equal(
      resolveCodexChildConversationNotification(
        routes,
        {
          method: "item/agentMessage/delta",
          params: {
            threadId: "thread-parent",
            turnId: "turn-current",
            itemId: "message-root",
            delta: "root output",
          },
        },
        "thread-parent",
      ),
      undefined,
    );
  });

  it("tracks aggregate child liveness from the same live-channel events as the TUI", () => {
    const parentTurnId = TurnId.make("turn-parent");
    const routes = new Map<string, TurnId>([
      ["thread-child-b", parentTurnId],
      ["thread-child-a", parentTurnId],
    ]);
    const registered = updateCodexChildConversationLiveness(
      new Map(),
      routes,
      { method: "item/completed", params: { threadId: "thread-parent" } },
      "2026-07-14T00:00:00.000Z",
    );

    assert.deepEqual(codexChildConversationThreadIdsForTurn(routes, parentTurnId), [
      "thread-child-a",
      "thread-child-b",
    ]);
    assert.equal(codexAggregateTurnHasUnfinishedChildren(routes, registered, parentTurnId), true);

    const childAStarted = updateCodexChildConversationLiveness(
      registered,
      routes,
      {
        method: "turn/started",
        params: {
          threadId: "thread-child-a",
          turn: { id: "turn-child-a", status: "inProgress" },
        },
      },
      "2026-07-14T00:00:01.000Z",
    );
    const childACompleted = updateCodexChildConversationLiveness(
      childAStarted,
      routes,
      {
        method: "turn/completed",
        params: {
          threadId: "thread-child-a",
          turn: { id: "turn-child-a", status: "completed" },
        },
      },
      "2026-07-14T00:00:02.000Z",
    );
    const allCompleted = updateCodexChildConversationLiveness(
      childACompleted,
      routes,
      {
        method: "thread/status/changed",
        params: { threadId: "thread-child-b", status: { type: "idle" } },
      },
      "2026-07-14T00:00:03.000Z",
    );

    assert.equal(childAStarted.get("thread-child-a")?.state, "active");
    assert.equal(childACompleted.get("thread-child-a")?.state, "inactive");
    assert.equal(allCompleted.get("thread-child-b")?.state, "inactive");
    assert.equal(
      codexAggregateTurnHasUnfinishedChildren(routes, allCompleted, parentTurnId),
      false,
    );
  });

  it("resets child liveness when Codex reuses a child thread for a later parent turn", () => {
    const firstParentTurnId = TurnId.make("turn-parent-first");
    const secondParentTurnId = TurnId.make("turn-parent-second");
    const firstRoutes = new Map<string, TurnId>([["thread-child", firstParentTurnId]]);
    const firstTurnCompleted = updateCodexChildConversationLiveness(
      new Map(),
      firstRoutes,
      {
        method: "turn/completed",
        params: {
          threadId: "thread-child",
          turn: { id: "turn-child-first", status: "completed" },
        },
      },
      "2026-07-14T00:00:00.000Z",
    );
    assert.equal(firstTurnCompleted.get("thread-child")?.state, "inactive");

    const secondRoutes = new Map<string, TurnId>([["thread-child", secondParentTurnId]]);
    const reassigned = updateCodexChildConversationLiveness(
      firstTurnCompleted,
      secondRoutes,
      { method: "item/completed", params: { threadId: "thread-parent" } },
      "2026-07-14T00:00:01.000Z",
    );

    assert.equal(reassigned.get("thread-child")?.parentTurnId, secondParentTurnId);
    assert.equal(reassigned.get("thread-child")?.state, "unknown");
    assert.equal(
      codexAggregateTurnHasUnfinishedChildren(secondRoutes, reassigned, secondParentTurnId),
      true,
    );
  });

  it("classifies live child work and terminal thread/read errors conservatively", () => {
    assert.equal(
      isCodexChildConversationWorkNotification({
        method: "item/agentMessage/delta",
        params: { threadId: "thread-child", turnId: "turn-child", delta: "progress" },
      }),
      true,
    );
    assert.equal(
      isCodexChildConversationWorkNotification({
        method: "thread/tokenUsage/updated",
        params: { threadId: "thread-child" },
      }),
      false,
    );
    assert.equal(
      isTerminalCodexChildThreadReadError(new Error("thread not loaded: child-1")),
      true,
    );
    assert.equal(
      isTerminalCodexChildThreadReadError(new Error("thread/read transport error: broken pipe")),
      false,
    );
  });
});

describe("Codex notification route fields", () => {
  it("retains turn and native item identities for hook and approval review lifecycle", () => {
    assert.deepStrictEqual(
      readCodexNotificationRouteFields({
        method: "hook/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          run: { id: "hook-1" },
        },
      }),
      {
        turnId: TurnId.make("turn-1"),
        itemId: ProviderItemId.make("hook-1"),
      },
    );
    assert.deepStrictEqual(
      readCodexNotificationRouteFields({
        method: "item/autoApprovalReview/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          reviewId: "review-1",
        },
      }),
      {
        turnId: TurnId.make("turn-1"),
        itemId: ProviderItemId.make("review-1"),
      },
    );
  });

  it("retains turn and item identities for progress and model lifecycle notifications", () => {
    assert.deepStrictEqual(
      readCodexNotificationRouteFields({
        method: "item/mcpToolCall/progress",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "mcp-1",
        },
      }),
      {
        turnId: TurnId.make("turn-1"),
        itemId: ProviderItemId.make("mcp-1"),
      },
    );
    assert.deepStrictEqual(
      readCodexNotificationRouteFields({
        method: "rawResponse/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          responseId: "response-1",
          usage: null,
        },
      }),
      {
        turnId: TurnId.make("turn-1"),
        itemId: undefined,
      },
    );
    assert.deepStrictEqual(
      readCodexNotificationRouteFields({
        method: "model/rerouted",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
        },
      }),
      {
        turnId: TurnId.make("turn-1"),
        itemId: undefined,
      },
    );
  });
});

function makeThreadOpenResponse(
  threadId: string,
): CodexRpc.ClientRequestResponsesByMethod["thread/start"] {
  return {
    cwd: "/tmp/project",
    model: "gpt-5.3-codex",
    modelProvider: "openai",
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: { type: "dangerFullAccess" },
    thread: {
      cliVersion: "0.143.0",
      createdAt: 1_713_403_200,
      cwd: "/tmp/project",
      ephemeral: false,
      id: threadId,
      modelProvider: "openai",
      preview: "",
      projectId: null,
      sessionId: "session-1",
      source: "cli",
      turns: [],
      status: {
        type: "idle",
      },
      updatedAt: 1_713_403_200,
    },
  } as unknown as CodexRpc.ClientRequestResponsesByMethod["thread/start"];
}

it("drains bounded chat stdout before retiring a child whose stderr already closed", async () => {
  const threadId = ThreadId.make("club-test-thread");
  const providerThreadId = "native-test-thread";
  const deltas = Array.from({ length: 24 }, (_, index) => `part-${index} `);
  const finalText = deltas.join("");
  const fixtureBinary = "codex-test-peer";
  const thread = makeThreadOpenResponse(providerThreadId);
  const fixture = `
    const fs = require("node:fs");
    const input = require("node:readline").createInterface({ input: process.stdin });
    const write = (value) => new Promise((resolve) =>
      process.stdout.write(JSON.stringify(value) + "\\n", resolve)
    );

    input.on("line", async (line) => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      const respond = (result) => write({ id: request.id, result });
      if (request.method === "initialize") {
        await respond({
          userAgent: "codex-test-peer",
          codexHome: process.cwd(),
          platformFamily: process.platform === "win32" ? "windows" : "unix",
          platformOs: process.platform,
        });
      } else if (request.method === "thread/start") {
        await respond(${JSON.stringify(thread)});
      } else if (request.method === "memory/status") {
        await respond({ v2ConsolidatedThreads: 0, v2Ready: false });
        fs.closeSync(2);
        const threadId = ${JSON.stringify(providerThreadId)};
        const turn = { id: "turn-1", status: "inProgress", items: [], error: null };
        const notify = (method, params) => write({ method, params: { threadId, ...params } });
        await notify("turn/started", { turn });
        await notify("thread/realtime/sdp", { sdp: "private-fixture-sdp" });
        for (const delta of ${JSON.stringify(deltas)}) {
          await notify("item/agentMessage/delta", { turnId: turn.id, itemId: "assistant-1", delta });
        }
        const item = { type: "agentMessage", id: "assistant-1", text: ${JSON.stringify(finalText)} };
        await notify("item/completed", { turnId: turn.id, item });
        await notify("turn/completed", { turn: { ...turn, status: "completed", items: [item] } });
        process.exit(0);
      }
    });
  `;

  await Effect.runPromise(
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const stderrClosed = yield* Deferred.make<void>();
      const nativeExited = yield* Deferred.make<void>();
      const childSpawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command) || command.command !== fixtureBinary) {
          return native.spawn(command);
        }
        return native
          .spawn(
            ChildProcess.make(process.execPath, ["-e", fixture], {
              cwd: tmpdir(),
              shell: false,
            }),
          )
          .pipe(
            Effect.map((child) => ({
              ...child,
              exitCode: child.exitCode.pipe(
                Effect.tap(() => Deferred.succeed(nativeExited, undefined)),
              ),
              stderr: child.stderr.pipe(Stream.ensuring(Deferred.succeed(stderrClosed, undefined))),
            })),
          );
      });
      const runtime = yield* makeCodexSessionRuntime({
        boundedHandoff: true,
        binaryPath: fixtureBinary,
        appServerCwd: tmpdir(),
        cwd: tmpdir(),
        threadId,
        runtimeMode: "full-access",
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childSpawner));

      const waitingForJournal = yield* Deferred.make<void>();
      const releaseJournal = yield* Deferred.make<void>();
      const seenExit = yield* Deferred.make<void>();
      const seenMethods: string[] = [];
      const seenText: string[] = [];
      yield* runtime.events.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            if (event.kind === "notification" && event.method === "item/agentMessage/delta") {
              yield* Deferred.succeed(waitingForJournal, undefined);
              yield* Deferred.await(releaseJournal);
              seenText.push(event.textDelta ?? "");
            }
            seenMethods.push(event.method);
            if (event.method === "session/exited") yield* Deferred.succeed(seenExit, undefined);
          }),
        ),
        Effect.forkScoped,
      );

      yield* runtime.start();
      const experimental = runtime.codexExperimental;
      if (!experimental) return yield* Effect.die(new Error("Fixture has no Codex controls"));
      yield* experimental({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
        action: { kind: "memoryStatus" },
      });
      yield* Deferred.await(waitingForJournal);
      yield* Deferred.await(stderrClosed);
      yield* Deferred.await(nativeExited);
      yield* Effect.sleep("25 millis");
      assert.equal((yield* runtime.getSession).status, "running");

      yield* Deferred.succeed(releaseJournal, undefined);
      yield* Deferred.await(seenExit);
      assert.deepEqual(seenText, deltas);
      assert.deepEqual(seenMethods.slice(-3), [
        "item/completed",
        "turn/completed",
        "session/exited",
      ]);
      assert.ok(seenMethods.every((method) => !method.startsWith("thread/realtime/")));
      assert.equal((yield* runtime.getSession).status, "closed");
      yield* runtime.close;
    }).pipe(Effect.scoped, Effect.timeout("8 seconds"), Effect.provide(NodeServices.layer)),
  );
});

it.each(["original", "successor", "mismatch"] as const)(
  "fences Codex goal pause after a delayed interrupt response (%s)",
  async (mode) => {
    const threadId = ThreadId.make("late-stop-club-thread");
    const fixtureBinary = "codex-late-stop-peer";
    const fixture = `
      const input = require("node:readline").createInterface({ input: process.stdin });
      const threadId = "late-stop-native-thread";
      const mode = ${JSON.stringify(mode)};
      const turn = { id: "turn-original", status: "inProgress", items: [], error: null };
      const goal = { threadId, status: "active", objective: "Fixture goal", tokensUsed: 0,
        timeUsedSeconds: 0, createdAt: 1713403200, updatedAt: 1713403200 };
      const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
      const notify = (method, turn) => write({ method, params: { threadId, turn } });
      let stopRequestId;
      input.on("line", (line) => {
        const request = JSON.parse(line);
        const respond = (result) => write({ id: request.id, result });
        switch (request.method) {
          case "initialize":
            respond({ userAgent: "fixture", codexHome: process.cwd(),
              platformFamily: process.platform === "win32" ? "windows" : "unix", platformOs: process.platform });
            break;
          case "thread/start":
            respond(${JSON.stringify(makeThreadOpenResponse("late-stop-native-thread"))});
            break;
          case "turn/steer":
            if (request.params.expectedTurnId !== turn.id) {
              respond({ turnId: "turn-successor" });
            } else {
              write({ id: request.id, error: { code: -32602, message: "expected active turn id turn-original but found turn-successor" } });
            }
            break;
          case "turn/interrupt":
            if (request.params.turnId !== turn.id || stopRequestId !== undefined) throw new Error("wrong interrupt target");
            stopRequestId = request.id;
            notify("turn/started", turn);
            break;
          case "memory/status":
            if (mode === "successor") {
              const successor = { ...turn, id: "turn-successor" };
              notify("turn/started", successor);
              notify("turn/completed", { ...successor, status: "completed" });
            }
            if (mode === "mismatch") {
              write({ id: stopRequestId, error: { code: -32602, message: "expected active turn id turn-original but found turn-successor" } });
            } else {
              write({ id: stopRequestId, result: {} });
            }
            respond({ v2ConsolidatedThreads: 0, v2Ready: false });
            break;
          case "thread/goal/get":
            respond({ goal });
            break;
          case "thread/goal/set":
            goal.status = request.params.status;
            respond({ goal });
            break;
        }
      });
    `;
    await Effect.runPromise(
      Effect.gen(function* () {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const childSpawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.command === fixtureBinary
            ? native.spawn(ChildProcess.make(process.execPath, ["-e", fixture], { shell: false }))
            : native.spawn(command),
        );
        const runtime = yield* makeCodexSessionRuntime({
          boundedHandoff: true,
          binaryPath: fixtureBinary,
          appServerCwd: tmpdir(),
          cwd: tmpdir(),
          threadId,
          runtimeMode: "full-access",
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childSpawner));
        const started = yield* Deferred.make<void>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            event.method === "turn/started" ? Deferred.succeed(started, undefined) : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* runtime.start();
        const interrupt = yield* runtime
          .interruptTurn(TurnId.make("turn-original"), () => true)
          .pipe(Effect.result, Effect.forkChild);
        yield* Deferred.await(started);
        assert.ok(runtime.codexExperimental);
        yield* runtime.codexExperimental({
          threadId,
          providerInstanceId: ProviderInstanceId.make("codex"),
          action: { kind: "memoryStatus" },
        });
        const result = yield* Fiber.join(interrupt);
        assert.equal(result._tag, mode === "mismatch" ? "Failure" : "Success");
        if (mode === "mismatch") {
          const steer = yield* runtime
            .steerTurn({
              expectedTurnId: TurnId.make("turn-original"),
              input: "Only for the original",
            })
            .pipe(Effect.result);
          assert.equal(steer._tag, "Failure");
        }
        if (result._tag === "Success") assert.equal(result.success?.(), mode === "original");
        assert.equal((yield* runtime.getGoal)?.status, mode === "original" ? "paused" : "active");
        yield* runtime.close;
      }).pipe(Effect.scoped, Effect.timeout("8 seconds"), Effect.provide(NodeServices.layer)),
    );
  },
);

describe("buildTurnStartParams", () => {
  it.each(["default", "plan"] as const)(
    "sends Persistent in both native effort fields without changing %s mode or permissions",
    (interactionMode) => {
      const build = (effort: "high" | "persistent") =>
        Effect.runSync(
          buildTurnStartParams({
            threadId: "provider-thread-1",
            runtimeMode: "approval-required",
            prompt: "Check the migration",
            model: "gpt-6.3-astra",
            serviceTier: "default",
            effort,
            interactionMode,
          }),
        );
      const high = build("high");
      const persistent = build("persistent");
      assert.equal(persistent.collaborationMode?.mode, interactionMode);
      assert.deepStrictEqual(persistent, {
        ...high,
        effort: "persistent",
        collaborationMode: {
          ...high.collaborationMode,
          settings: { ...high.collaborationMode?.settings, reasoning_effort: "persistent" },
        },
      });
    },
  );

  it("includes plan collaboration mode when requested", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "full-access",
        prompt: "Make a plan",
        model: "gpt-5.3-codex",
        effort: "medium",
        interactionMode: "plan",
      }),
    );

    assert.deepStrictEqual(params, {
      threadId: "provider-thread-1",
      approvalPolicy: "never",
      sandboxPolicy: {
        type: "dangerFullAccess",
      },
      input: [
        {
          type: "text",
          text: "Make a plan",
        },
      ],
      model: "gpt-5.3-codex",
      effort: "medium",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "medium",
          developer_instructions: CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("includes default collaboration mode and image attachments", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "auto-accept-edits",
        prompt: "Implement it",
        model: "gpt-5.3-codex",
        interactionMode: "default",
        attachments: [
          {
            type: "image",
            url: "data:image/png;base64,abc",
          },
        ],
      }),
    );

    assert.deepStrictEqual(params, {
      threadId: "provider-thread-1",
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
      },
      input: [
        {
          type: "text",
          text: "Implement it",
        },
        {
          type: "image",
          url: "data:image/png;base64,abc",
        },
      ],
      model: "gpt-5.3-codex",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "medium",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("normalizes a persisted Claude auto mode when a thread switches to Codex", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "auto-accept-edits",
        prompt: "Continue with Codex",
        model: "gpt-5.3-codex",
        interactionMode: "auto",
      }),
    );

    assert.equal(params.collaborationMode?.mode, "default");
    assert.equal(
      params.collaborationMode?.settings.developer_instructions,
      CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
    );
  });

  it("omits collaboration mode when interaction mode is absent", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "approval-required",
        prompt: "Review",
      }),
    );

    assert.deepStrictEqual(params, {
      threadId: "provider-thread-1",
      approvalPolicy: "untrusted",
      sandboxPolicy: {
        type: "readOnly",
      },
      input: [
        {
          type: "text",
          text: "Review",
        },
      ],
    });
  });

  it("includes additional directories as workspace-write writable roots", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        cwd: "/tmp/project",
        runtimeMode: "auto-accept-edits",
        prompt: "Implement it",
        additionalDirectories: ["/tmp/docs", "/tmp/tools"],
      }),
    );

    assert.equal(params.cwd, "/tmp/project");
    assert.deepStrictEqual(params.environments, [
      {
        environmentId: "local",
        cwd: "/tmp/project",
        runtimeWorkspaceRoots: ["/tmp/project", "/tmp/docs", "/tmp/tools"],
      },
    ]);
    assert.deepStrictEqual(params.runtimeWorkspaceRoots, [
      "/tmp/project",
      "/tmp/docs",
      "/tmp/tools",
    ]);
    assert.deepStrictEqual(params.sandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: ["/tmp/docs", "/tmp/tools"],
    });
  });
});

describe("buildTurnSteerParams", () => {
  it("builds the upstream Codex turn/steer shape without turn-start overrides", () => {
    const params = Effect.runSync(
      buildTurnSteerParams({
        threadId: "provider-thread-1",
        expectedTurnId: TurnId.make("turn-active"),
        prompt: "stay on this path",
        attachments: [
          {
            type: "image",
            url: "data:image/png;base64,abc",
          },
        ],
      }),
    );

    assert.deepStrictEqual(params, {
      threadId: "provider-thread-1",
      expectedTurnId: "turn-active",
      input: [
        {
          type: "text",
          text: "stay on this path",
        },
        {
          type: "image",
          url: "data:image/png;base64,abc",
        },
      ],
    });
  });
});

describe("readCodexSteerExpectedTurnMismatchActualTurnId", () => {
  it("extracts the app-server reported active turn id from upstream mismatch errors", () => {
    const actualTurnId = readCodexSteerExpectedTurnMismatchActualTurnId(
      CodexErrors.CodexAppServerRequestError.invalidRequest(
        "expected active turn id `turn-old` but found `turn-new`",
      ),
    );

    assert.equal(actualTurnId, "turn-new");
  });

  it("extracts the app-server reported active turn id from upstream interrupt mismatches", () => {
    const actualTurnId = readCodexExpectedActiveTurnMismatchActualTurnId(
      CodexErrors.CodexAppServerRequestError.invalidRequest(
        "expected active turn id turn-old but found turn-new",
      ),
    );

    assert.equal(actualTurnId, "turn-new");
  });

  it("ignores unrelated turn/steer request errors", () => {
    const actualTurnId = readCodexSteerExpectedTurnMismatchActualTurnId(
      CodexErrors.CodexAppServerRequestError.invalidRequest("cannot steer a review turn"),
    );

    assert.equal(actualTurnId, undefined);
  });
});

describe("Codex context compaction steer guard", () => {
  it("recognizes upstream context-compaction item type spellings", () => {
    assert.equal(isCodexContextCompactionItemType("contextCompaction"), true);
    assert.equal(isCodexContextCompactionItemType("context_compaction"), true);
    assert.equal(isCodexContextCompactionItemType("context-compaction"), true);
    assert.equal(isCodexContextCompactionItemType("commandExecution"), false);
    assert.equal(isCodexContextCompactionItemType(undefined), false);
  });

  it("tracks context compaction item lifecycle until item or turn completion", () => {
    const turnId = TurnId.make("turn-active");
    const itemId = ProviderItemId.make("context-1");

    const started = updateCodexActiveContextCompactions(new Map(), {
      method: "item/started",
      providerThreadId: "provider-thread-1",
      turnId,
      itemId,
      itemType: "contextCompaction",
      observedAt: "2026-05-26T00:00:00.000Z",
    });

    assert.deepStrictEqual(Array.from(started.values()), [
      {
        providerThreadId: "provider-thread-1",
        turnId,
        itemId,
        startedAt: "2026-05-26T00:00:00.000Z",
      },
    ]);

    const ignored = updateCodexActiveContextCompactions(started, {
      method: "item/started",
      providerThreadId: "provider-thread-1",
      turnId,
      itemId: ProviderItemId.make("command-1"),
      itemType: "commandExecution",
      observedAt: "2026-05-26T00:00:01.000Z",
    });
    assert.equal(ignored.size, 1);

    const completed = updateCodexActiveContextCompactions(started, {
      method: "item/completed",
      providerThreadId: "provider-thread-1",
      turnId,
      itemId,
      itemType: undefined,
      observedAt: "2026-05-26T00:00:02.000Z",
    });
    assert.equal(completed.size, 0);

    const restarted = updateCodexActiveContextCompactions(completed, {
      method: "item/started",
      providerThreadId: "provider-thread-1",
      turnId,
      itemId,
      itemType: "contextCompaction",
      observedAt: "2026-05-26T00:00:03.000Z",
    });
    const turnCompleted = updateCodexActiveContextCompactions(restarted, {
      method: "turn/completed",
      providerThreadId: "provider-thread-1",
      turnId,
      observedAt: "2026-05-26T00:00:04.000Z",
    });
    assert.equal(turnCompleted.size, 0);
  });

  it("builds a structured compact-turn steer precondition error without prompt data", () => {
    const error = buildCodexActiveContextCompactionSteerError({
      providerThreadId: "provider-thread-1",
      turnId: TurnId.make("turn-active"),
      itemId: ProviderItemId.make("context-1"),
      startedAt: "2026-05-26T00:00:00.000Z",
    });

    assert.equal(error.code, -32600);
    assert.equal(error.errorMessage, "cannot steer a compact turn");
    assert.deepStrictEqual(error.data, {
      message: "cannot steer a compact turn",
      codexErrorInfo: {
        activeTurnNotSteerable: {
          turnKind: "compact",
        },
      },
      additionalDetails: {
        providerThreadId: "provider-thread-1",
        turnId: "turn-active",
        itemId: "context-1",
        contextCompactionStartedAt: "2026-05-26T00:00:00.000Z",
      },
    });
  });
});

describe("Codex steer processing diagnostics", () => {
  it("recognizes upstream user-message item type spellings", () => {
    assert.equal(isCodexUserMessageItemType("userMessage"), true);
    assert.equal(isCodexUserMessageItemType("user_message"), true);
    assert.equal(isCodexUserMessageItemType("user-message"), true);
    assert.equal(isCodexUserMessageItemType("commandExecution"), false);
    assert.equal(isCodexUserMessageItemType(undefined), false);
  });

  it("summarizes active app-server child processes without leaking credential material", () => {
    const diagnostics = summarizeCodexAppServerChildProcesses({
      appServerPid: 100,
      diagnosticsRootPid: 1,
      rows: [
        {
          pid: 100,
          ppid: 1,
          pgid: 100,
          status: "S",
          cpuPercent: 0.1,
          rssBytes: 10_000,
          elapsed: "12:00",
          command: "codex app-server",
        },
        {
          pid: 101,
          ppid: 100,
          pgid: 100,
          status: "S",
          cpuPercent: 1.5,
          rssBytes: 20_000,
          elapsed: "21:50",
          command:
            "/opt/anaconda3/bin/python /opt/anaconda3/bin/selene burst . 262 --token npm_abcdEFGHijklMNOPqrstUVWX",
        },
        {
          pid: 102,
          ppid: 101,
          pgid: 100,
          status: "R",
          cpuPercent: 2.25,
          rssBytes: 30_000,
          elapsed: "00:05",
          command: "codex exec --model gpt-5.5 --auth-file /Users/mike/.codex/auth.json",
        },
        {
          pid: 200,
          ppid: 1,
          pgid: 200,
          status: "S",
          cpuPercent: 99,
          rssBytes: 99_000,
          elapsed: "00:01",
          command: "unrelated",
        },
      ],
    });

    assert.equal(diagnostics.status, "available");
    if (diagnostics.status !== "available") return;
    assert.equal(diagnostics.processCount, 2);
    assert.equal(diagnostics.activeProcessCount, 2);
    assert.equal(diagnostics.supportProcessCount, 0);
    assert.equal(diagnostics.totalCpuPercent, 3.75);
    assert.equal(diagnostics.totalRssBytes, 50_000);
    assert.equal(diagnostics.longestElapsed, "21:50");
    assert.deepStrictEqual(
      diagnostics.processes.map((process) => [
        process.pid,
        process.ppid,
        process.depth,
        process.role,
        process.command,
      ]),
      [
        [101, 100, 0, "active", "selene burst . 262"],
        [102, 101, 1, "active", "codex exec --model gpt-5.5"],
      ],
    );
    assert.equal(diagnostics.processes[0]?.childPids[0], 102);
    assert.ok(!diagnostics.processes[0]?.command.includes("npm_abcd"));
    assert.ok(!diagnostics.processes[1]?.command.includes("auth.json"));
  });

  it("classifies persistent Codex helper processes as support instead of active turn work", () => {
    const diagnostics = summarizeCodexAppServerChildProcesses({
      appServerPid: 100,
      diagnosticsRootPid: 1,
      rows: [
        {
          pid: 100,
          ppid: 1,
          pgid: 100,
          status: "S",
          cpuPercent: 0,
          rssBytes: 10_000,
          elapsed: "12:00",
          command: "codex app-server",
        },
        {
          pid: 101,
          ppid: 100,
          pgid: 100,
          status: "S",
          cpuPercent: 0,
          rssBytes: 20_000,
          elapsed: "11:50",
          command: "/Applications/Codex.app/Contents/Resources/SkyComputerUseClient mcp",
        },
        {
          pid: 102,
          ppid: 100,
          pgid: 100,
          status: "S",
          cpuPercent: 0,
          rssBytes: 30_000,
          elapsed: "11:45",
          command: "/Applications/Codex.app/Contents/Resources/node_repl",
        },
        {
          pid: 103,
          ppid: 100,
          pgid: 100,
          status: "S",
          cpuPercent: 0,
          rssBytes: 40_000,
          elapsed: "11:40",
          command: "/Applications/Codex.app/Contents/Resources/codex app-server --listen stdio://",
        },
        {
          pid: 104,
          ppid: 100,
          pgid: 100,
          status: "R",
          cpuPercent: 5,
          rssBytes: 50_000,
          elapsed: "00:02",
          command: "bash -lc yarn build",
        },
        {
          pid: 105,
          ppid: 100,
          pgid: 100,
          status: "S",
          cpuPercent: 0,
          rssBytes: 60_000,
          elapsed: "11:35",
          command:
            "/Users/mike/.nvm/versions/node/v25.9.0/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex app-server",
        },
      ],
    });

    assert.equal(diagnostics.status, "available");
    if (diagnostics.status !== "available") return;
    assert.equal(diagnostics.processCount, 5);
    assert.equal(diagnostics.activeProcessCount, 1);
    assert.equal(diagnostics.supportProcessCount, 4);
    assert.deepStrictEqual(
      diagnostics.processes.map((process) => [process.pid, process.role, process.supportReason]),
      [
        [101, "support", "codex-bundled-computer-use-mcp"],
        [102, "support", "codex-bundled-node-repl"],
        [103, "support", "codex-bundled-nested-app-server"],
        [104, "active", undefined],
        [105, "support", "codex-app-server-runtime"],
      ],
    );
  });

  it("marks the oldest unprocessed steer when Codex emits the injected user message item", () => {
    const turnId = TurnId.make("turn-active");
    const first = {
      steerId: "steer-1",
      providerThreadId: "provider-thread-1",
      turnId,
      requestedAt: "2026-05-26T00:00:00.000Z",
      acknowledgedAt: "2026-05-26T00:00:00.100Z",
      acknowledgedAtMs: 100,
      ackLatencyMs: 100,
      promptByteLength: 10,
      attachmentCount: 0,
      warningCount: 0,
    };
    const second = {
      ...first,
      steerId: "steer-2",
      requestedAt: "2026-05-26T00:00:02.000Z",
      acknowledgedAt: "2026-05-26T00:00:02.100Z",
      acknowledgedAtMs: 2_100,
    };

    const { pending, next } = updateCodexPendingSteerProcessingFromNotification(
      new Map([
        [first.steerId, first],
        [second.steerId, second],
      ]),
      {
        method: "item/started",
        providerThreadId: "provider-thread-1",
        turnId,
        itemId: ProviderItemId.make("user-message-1"),
        itemType: "userMessage",
        observedAt: "2026-05-26T00:00:03.000Z",
        observedAtMs: 3_000,
      },
    );

    assert.equal(pending?.steerId, "steer-1");
    assert.equal(pending?.providerUserMessageItemId, "user-message-1");
    assert.equal(pending?.providerUserMessageMethod, "item/started");
    assert.equal(pending?.ackToProviderItemMs, 2_900);
    assert.equal(next.get("steer-2")?.processedAt, undefined);
  });

  it("binds a user message lifecycle pair to only one pending steer", () => {
    const turnId = TurnId.make("turn-active");
    const first = {
      steerId: "steer-1",
      providerThreadId: "provider-thread-1",
      turnId,
      requestedAt: "2026-05-26T00:00:00.000Z",
      acknowledgedAt: "2026-05-26T00:00:00.100Z",
      acknowledgedAtMs: 100,
      ackLatencyMs: 100,
      promptByteLength: 10,
      attachmentCount: 0,
      warningCount: 0,
    };
    const second = {
      ...first,
      steerId: "steer-2",
      requestedAt: "2026-05-26T00:00:02.000Z",
      acknowledgedAt: "2026-05-26T00:00:02.100Z",
      acknowledgedAtMs: 2_100,
    };
    const itemId = ProviderItemId.make("user-message-1");
    const started = updateCodexPendingSteerProcessingFromNotification(
      new Map([
        [first.steerId, first],
        [second.steerId, second],
      ]),
      {
        method: "item/started",
        providerThreadId: "provider-thread-1",
        turnId,
        itemId,
        itemType: "userMessage",
        observedAt: "2026-05-26T00:00:03.000Z",
        observedAtMs: 3_000,
      },
    );

    const completed = updateCodexPendingSteerProcessingFromNotification(started.next, {
      method: "item/completed",
      providerThreadId: "provider-thread-1",
      turnId,
      itemId,
      itemType: "userMessage",
      observedAt: "2026-05-26T00:00:03.100Z",
      observedAtMs: 3_100,
    });

    assert.equal(started.pending?.steerId, "steer-1");
    assert.equal(completed.pending, undefined);
    assert.equal(completed.next.get("steer-1")?.providerUserMessageMethod, "item/started");
    assert.equal(completed.next.get("steer-2")?.processedAt, undefined);
  });

  it("ignores non-user-message notifications when tracking steer processing", () => {
    const turnId = TurnId.make("turn-active");
    const pendingSteer = {
      steerId: "steer-1",
      providerThreadId: "provider-thread-1",
      turnId,
      requestedAt: "2026-05-26T00:00:00.000Z",
      acknowledgedAt: "2026-05-26T00:00:00.000Z",
      acknowledgedAtMs: 0,
      ackLatencyMs: 0,
      promptByteLength: 10,
      attachmentCount: 0,
      warningCount: 0,
    };

    const result = updateCodexPendingSteerProcessingFromNotification(
      new Map([[pendingSteer.steerId, pendingSteer]]),
      {
        method: "item/started",
        providerThreadId: "provider-thread-1",
        turnId,
        itemId: ProviderItemId.make("command-1"),
        itemType: "commandExecution",
        observedAt: "2026-05-26T00:00:03.000Z",
        observedAtMs: 3_000,
      },
    );

    assert.equal(result.pending, undefined);
    assert.equal(result.next.get("steer-1")?.processedAt, undefined);
  });
});

describe("isRecoverableThreadResumeError", () => {
  it("matches missing thread errors", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Thread does not exist",
        }),
      ),
      true,
    );
  });

  it("matches Codex thread-store rollout path resolution failures", () => {
    // Codex rust-v0.149.1 thread-store wording for a deleted or archived
    // thread record. It never says "thread", so the generic snippets alone
    // would let this fail the resume instead of starting a fresh thread.
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage:
            "failed to resolve rollout path `/tmp/rollout-x.jsonl`: file does not exist",
        }),
      ),
      true,
    );
  });

  it("ignores non-recoverable resume errors", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Permission denied",
        }),
      ),
      false,
    );
  });

  it("ignores unrelated missing-resource errors that do not mention threads", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Config file not found",
        }),
      ),
      false,
    );
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Model does not exist",
        }),
      ),
      false,
    );
  });
});

describe("buildCodexThreadSnapshotBackfillEvents", () => {
  it("emits normal lifecycle events for the latest assistant snapshot turn", () => {
    const events = buildCodexThreadSnapshotBackfillEvents({
      threadId: ThreadId.make("thread-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThread: {
        id: "provider-thread-1",
        turns: [
          {
            id: "turn-old",
            status: "completed",
            startedAt: 1_779_000_000,
            completedAt: 1_779_000_001,
            items: [
              {
                id: "old-message",
                type: "agentMessage",
                text: "old response",
              },
            ],
          },
          {
            id: "turn-new",
            status: "interrupted",
            startedAt: 1_779_000_100,
            completedAt: null,
            items: [
              {
                id: "new-message",
                type: "agentMessage",
                text: "new response",
              },
              {
                id: "empty-message",
                type: "agentMessage",
                text: "   ",
              },
              {
                id: "context-1",
                type: "contextCompaction",
              },
            ],
          },
        ],
      },
      createdAt: "2026-05-24T00:00:00.000Z",
      reason: "session-resume",
    });

    assert.deepStrictEqual(
      events.map((event) => ({
        id: event.id,
        method: event.method,
        turnId: event.turnId,
        itemId: event.itemId,
        createdAt: event.createdAt,
      })),
      [
        {
          id: "codex-snapshot:session-resume:provider-thread-1:turn-new:turn-started",
          method: "turn/started",
          turnId: "turn-new",
          itemId: undefined,
          createdAt: "2026-05-17T06:41:40.000Z",
        },
        {
          id: "codex-snapshot:session-resume:provider-thread-1:turn-new:new-message:item-completed",
          method: "item/completed",
          turnId: "turn-new",
          itemId: "new-message",
          createdAt: "2026-05-24T00:00:00.000Z",
        },
        {
          id: "codex-snapshot:session-resume:provider-thread-1:turn-new:turn-completed",
          method: "turn/completed",
          turnId: "turn-new",
          itemId: undefined,
          createdAt: "2026-05-24T00:00:00.000Z",
        },
      ],
    );
    assert.deepStrictEqual(events[1]?.payload, {
      completedAtMs: Date.parse("2026-05-24T00:00:00.000Z"),
      threadId: "provider-thread-1",
      turnId: "turn-new",
      item: {
        id: "new-message",
        type: "agentMessage",
        text: "new response",
      },
    });
  });

  it("can focus a non-latest turn for delayed send-turn snapshot polling", () => {
    const events = buildCodexThreadSnapshotBackfillEvents({
      threadId: ThreadId.make("thread-1"),
      providerThread: {
        id: "provider-thread-1",
        turns: [
          {
            id: "turn-target",
            status: "completed",
            startedAt: 1_779_000_000,
            completedAt: 1_779_000_010,
            items: [
              {
                id: "target-message",
                type: "agentMessage",
                text: "target response",
              },
            ],
          },
          {
            id: "turn-latest",
            status: "completed",
            startedAt: 1_779_000_020,
            completedAt: 1_779_000_030,
            items: [
              {
                id: "latest-message",
                type: "agentMessage",
                text: "latest response",
              },
            ],
          },
        ],
      },
      createdAt: "2026-05-24T00:00:00.000Z",
      reason: "send-turn-follow-up",
      focusTurnId: TurnId.make("turn-target"),
    });

    assert.deepStrictEqual(
      events.map((event) => event.turnId),
      ["turn-target", "turn-target", "turn-target"],
    );
    assert.equal(events[1]?.itemId, "target-message");
  });

  it("keeps in-progress turns running when thread/read reports idle with a live in-progress turn", () => {
    const events = buildCodexThreadSnapshotBackfillEvents({
      threadId: ThreadId.make("thread-1"),
      providerThread: {
        id: "provider-thread-1",
        status: { type: "idle" },
        turns: [
          {
            id: "turn-stale",
            status: "inProgress",
            startedAt: 1_779_000_000,
            completedAt: null,
            items: [
              {
                id: "target-message",
                type: "agentMessage",
                text: "target response",
              },
            ],
          },
        ],
      },
      createdAt: "2026-05-24T00:00:00.000Z",
      reason: "thread-status-idle-reconciliation",
      focusTurnId: TurnId.make("turn-stale"),
    });

    assert.deepStrictEqual(
      events.map((event) => event.method),
      ["turn/started", "item/completed"],
    );
    assert.equal(events.at(-1)?.method, "item/completed");
  });

  it("interrupts in-progress turns when thread/read reports a system error thread", () => {
    const events = buildCodexThreadSnapshotBackfillEvents({
      threadId: ThreadId.make("thread-1"),
      providerThread: {
        id: "provider-thread-1",
        status: { type: "systemError" },
        turns: [
          {
            id: "turn-stale",
            status: "inProgress",
            startedAt: 1_779_000_000,
            completedAt: null,
            items: [
              {
                id: "target-message",
                type: "agentMessage",
                text: "target response",
              },
            ],
          },
        ],
      },
      createdAt: "2026-05-24T00:00:00.000Z",
      reason: "thread-status-idle-reconciliation",
      focusTurnId: TurnId.make("turn-stale"),
    });

    assert.deepStrictEqual(
      events.map((event) => event.method),
      ["turn/started", "item/completed", "turn/completed"],
    );
    assert.deepStrictEqual(events[2]?.payload, {
      threadId: "provider-thread-1",
      turn: {
        id: "turn-stale",
        status: "interrupted",
        startedAt: 1_779_000_000,
        completedAt: null,
        items: [
          {
            id: "target-message",
            type: "agentMessage",
            text: "target response",
          },
        ],
      },
    });
  });
});

describe("selectCodexActiveSnapshotTurn", () => {
  it("restores only an in-progress Codex turn from a resumed thread snapshot", () => {
    const activeTurn = selectCodexActiveSnapshotTurn({
      id: "provider-thread-1",
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          id: "turn-completed",
          status: "completed",
          items: [],
        },
        {
          id: "turn-running",
          status: "inProgress",
          items: [],
        },
      ],
    });

    assert.equal(activeTurn?.id, "turn-running");
  });

  it("does not restore stale active state when thread/read has no in-progress turn", () => {
    const activeTurn = selectCodexActiveSnapshotTurn({
      id: "provider-thread-1",
      status: { type: "active", activeFlags: [] },
      turns: [
        {
          id: "turn-completed",
          status: "completed",
          items: [],
        },
      ],
    });

    assert.equal(activeTurn, undefined);
  });

  it("does not restore active state from an idle Codex thread snapshot", () => {
    const activeTurn = selectCodexActiveSnapshotTurn({
      id: "provider-thread-1",
      status: { type: "idle" },
      turns: [
        {
          id: "turn-completed",
          status: "completed",
          items: [],
        },
      ],
    });

    assert.equal(activeTurn, undefined);
  });
});

describe("openCodexThread", () => {
  it.each([undefined, "native-thread"])(
    "passes the selected context budget on open %s",
    async (resumeThreadId) => {
      let payload: { config?: Record<string, unknown> } | undefined;
      const client = {
        raw: {
          request: (_method: "thread/start" | "thread/resume", input: unknown) => {
            payload = input as typeof payload;
            return Effect.succeed(makeThreadOpenResponse("native-thread"));
          },
        },
      };
      for (const modelContextWindow of [200_000, 872_000, undefined]) {
        await Effect.runPromise(
          openCodexThread({
            client,
            threadId: ThreadId.make("context-config"),
            cwd: "/tmp/project",
            runtimeMode: "approval-required",
            requestedModel: "gpt-6-astra",
            serviceTier: "default",
            modelContextWindow,
            resumeThreadId,
          }),
        );
        assert.equal(payload?.config?.model_context_window, modelContextWindow);
      }
    },
  );

  it.each([undefined, "native-thread"])(
    "sets explicit reasoning configuration on open %s",
    async (resumeThreadId) => {
      let payload: { config?: Record<string, unknown> } | undefined;
      const client = {
        raw: {
          request: (_method: "thread/start" | "thread/resume", input: unknown) => {
            payload = input as typeof payload;
            return Effect.succeed(makeThreadOpenResponse("native-thread"));
          },
        },
      };
      for (const effort of ["high", "low", "persistent"] as const) {
        await Effect.runPromise(
          openCodexThread({
            client,
            threadId: ThreadId.make("effort-config"),
            cwd: "/tmp/project",
            runtimeMode: "approval-required",
            requestedModel: effort === "persistent" ? "gpt-6.3-astra" : "gpt-6-astra",
            serviceTier: "default",
            effort,
            resumeThreadId,
          }),
        );
        assert.equal(payload?.config?.model_reasoning_effort, effort);
        assert.equal(
          payload?.config?.model_auto_compact_token_limit,
          CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT,
        );
      }
    },
  );
  it("leaves native instructions and config discovery untouched for blank Club guidance", async () => {
    let reads = 0;
    let payload: unknown;
    const client = {
      raw: {
        request: (_method: "thread/start" | "thread/resume", input: unknown) => {
          payload = input;
          return Effect.succeed(makeThreadOpenResponse("native-thread"));
        },
      },
    };
    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("native-guidance"),
        cwd: "/tmp/project",
        runtimeMode: "approval-required",
        requestedModel: undefined,
        serviceTier: undefined,
        resumeThreadId: undefined,
        customInstructions: " \n ",
        readConfig: () => {
          reads += 1;
          return Effect.succeed({ config: {}, origins: {} });
        },
      }),
    );
    assert.equal(reads, 0);
    assert.equal(Object.hasOwn(payload as object, "developerInstructions"), false);
  });
  it.each([undefined, "existing-thread"])(
    "forwards native custom instructions on open %s",
    async (resumeThreadId) => {
      const calls: unknown[] = [];
      const client = {
        raw: {
          request: (_method: "thread/start" | "thread/resume", payload: unknown) => {
            calls.push(payload);
            return Effect.succeed(makeThreadOpenResponse("native-thread"));
          },
        },
      };
      await Effect.runPromise(
        openCodexThread({
          client,
          threadId: ThreadId.make("native-guidance"),
          cwd: "/tmp/project",
          runtimeMode: "approval-required",
          requestedModel: undefined,
          serviceTier: undefined,
          resumeThreadId,
          customInstructions: "Follow project rules.",
          readConfig: () =>
            Effect.succeed({
              config: { developer_instructions: "Preserve native guidance." },
              origins: {},
            }),
        }),
      );
      assert.equal(
        (calls[0] as { developerInstructions?: string }).developerInstructions,
        "Preserve native guidance.\n\n<user-instructions>\nFollow project rules.\n</user-instructions>",
      );
    },
  );
  it.each([null, undefined, ""])(
    "retains custom guidance when native instructions are %s",
    async (native) => {
      let payload: unknown;
      const client = {
        raw: {
          request: (_method: "thread/start" | "thread/resume", input: unknown) => {
            payload = input;
            return Effect.succeed(makeThreadOpenResponse("native-thread"));
          },
        },
      };
      await Effect.runPromise(
        openCodexThread({
          client,
          threadId: ThreadId.make("native-guidance"),
          cwd: "/tmp/project",
          runtimeMode: "approval-required",
          requestedModel: undefined,
          serviceTier: undefined,
          resumeThreadId: undefined,
          customInstructions: "Follow project rules.",
          readConfig: () =>
            Effect.succeed({
              config: native === undefined ? {} : { developer_instructions: native },
              origins: {},
            }),
        }),
      );
      assert.equal(
        (payload as { developerInstructions: string }).developerInstructions,
        "<user-instructions>\nFollow project rules.\n</user-instructions>",
      );
    },
  );
  it.each(["read failure", "malformed native instructions", "missing reader"])(
    "does not open a thread or expose config values after %s",
    async (failure) => {
      let opened = false;
      const client = {
        raw: {
          request: (_method: "thread/start" | "thread/resume", _payload: unknown) => {
            opened = true;
            return Effect.succeed(makeThreadOpenResponse("native-thread"));
          },
        },
      };
      const result = await Effect.runPromiseExit(
        openCodexThread({
          client,
          threadId: ThreadId.make("native-guidance"),
          cwd: "/tmp/project",
          runtimeMode: "approval-required",
          requestedModel: undefined,
          serviceTier: undefined,
          resumeThreadId: "existing-thread",
          customInstructions: "Club custom private text.",
          ...(failure === "missing reader"
            ? {}
            : {
                readConfig: () =>
                  failure === "read failure"
                    ? Effect.fail(
                        new CodexErrors.CodexAppServerRequestError({
                          code: -32603,
                          errorMessage: "Native private text.",
                        }),
                      )
                    : Effect.succeed({
                        config: { developer_instructions: ["Native private text."] },
                        origins: {},
                      } as unknown as CodexRpc.ClientRequestResponsesByMethod["config/read"]),
              }),
        }),
      );
      assert.equal(result._tag, "Failure");
      assert.equal(opened, false);
      assert.equal(JSON.stringify(result).includes("Native private text."), false);
      assert.equal(JSON.stringify(result).includes("Club custom private text."), false);
    },
  );
  it("falls back to thread/start when resume fails recoverably", async () => {
    const calls: Array<{ method: "thread/start" | "thread/resume"; payload: unknown }> = [];
    const started = makeThreadOpenResponse("fresh-thread");
    const client = {
      raw: {
        request: (method: "thread/start" | "thread/resume", payload: unknown) => {
          calls.push({ method, payload });
          if (method === "thread/resume") {
            return Effect.fail(
              new CodexErrors.CodexAppServerRequestError({
                code: -32603,
                errorMessage: "thread not found",
              }),
            );
          }
          return Effect.succeed(started);
        },
      },
    };

    const opened = await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: "stale-thread",
      }),
    );

    assert.equal(opened.thread.id, "fresh-thread");
    assert.deepStrictEqual(
      calls.map((call) => call.method),
      ["thread/resume", "thread/start"],
    );
    for (const call of calls) {
      const payload = call.payload as {
        readonly config?: Record<string, unknown>;
        readonly environments?: ReadonlyArray<{
          readonly environmentId: string;
          readonly cwd: string;
          readonly runtimeWorkspaceRoots?: ReadonlyArray<string>;
        }>;
        readonly runtimeWorkspaceRoots?: ReadonlyArray<string>;
      };
      assert.deepStrictEqual(payload.config, {
        model_auto_compact_token_limit: CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT,
        model_auto_compact_token_limit_scope: "total",
      });
      assert.deepStrictEqual(payload.environments, [
        {
          environmentId: "local",
          cwd: "/tmp/project",
          runtimeWorkspaceRoots: ["/tmp/project"],
        },
      ]);
      assert.deepStrictEqual(payload.runtimeWorkspaceRoots, ["/tmp/project"]);
    }
  });

  it("preserves workspace-write roots alongside Codex auto-compaction overrides", async () => {
    const calls: Array<{ method: "thread/start" | "thread/resume"; payload: unknown }> = [];
    const client = {
      raw: {
        request: (method: "thread/start" | "thread/resume", payload: unknown) => {
          calls.push({ method, payload });
          return Effect.succeed(makeThreadOpenResponse("fresh-thread"));
        },
      },
    };

    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "auto-accept-edits",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: undefined,
        additionalDirectories: ["/tmp/extra"],
      }),
    );

    const payload = calls[0]?.payload as {
      readonly config?: Record<string, unknown>;
      readonly environments?: ReadonlyArray<{
        readonly environmentId: string;
        readonly cwd: string;
        readonly runtimeWorkspaceRoots?: ReadonlyArray<string>;
      }>;
      readonly runtimeWorkspaceRoots?: ReadonlyArray<string>;
    };
    assert.deepStrictEqual(payload.config, {
      model_auto_compact_token_limit: CODEX_DEFAULT_AUTO_COMPACT_TOKEN_LIMIT,
      model_auto_compact_token_limit_scope: "total",
      sandbox_workspace_write: {
        writable_roots: ["/tmp/extra"],
      },
    });
    assert.deepStrictEqual(payload.environments, [
      {
        environmentId: "local",
        cwd: "/tmp/project",
        runtimeWorkspaceRoots: ["/tmp/project", "/tmp/extra"],
      },
    ]);
    assert.deepStrictEqual(payload.runtimeWorkspaceRoots, ["/tmp/project", "/tmp/extra"]);
  });

  it("uses a configured auto-compact token limit for both thread/start and thread/resume", async () => {
    const calls: Array<{ method: "thread/start" | "thread/resume"; payload: unknown }> = [];
    const client = {
      raw: {
        request: (method: "thread/start" | "thread/resume", payload: unknown) => {
          calls.push({ method, payload });
          return Effect.succeed(makeThreadOpenResponse("fresh-thread"));
        },
      },
    };

    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: undefined,
        autoCompactTokenLimit: 150_000,
      }),
    );
    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: "existing-thread",
        autoCompactTokenLimit: 150_000,
      }),
    );

    assert.deepStrictEqual(
      calls.map((call) => call.method),
      ["thread/start", "thread/resume"],
    );
    for (const call of calls) {
      const payload = call.payload as { readonly config?: Record<string, unknown> };
      assert.deepStrictEqual(payload.config, {
        model_auto_compact_token_limit: 150_000,
        model_auto_compact_token_limit_scope: "total",
      });
    }
  });

  it("configures the browser MCP without serializing its bearer into app-server params", async () => {
    let payload: unknown;
    const client = {
      raw: {
        request: (_method: "thread/start" | "thread/resume", input: unknown) => {
          payload = input;
          return Effect.succeed(makeThreadOpenResponse("fresh-thread"));
        },
      },
    };
    const authorization = "Bearer test-secret-that-must-not-enter-json-rpc";
    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-browser"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: undefined,
        agentBrowserMcp: {
          url: "http://127.0.0.1:43210/mcp",
          authorization,
          threadId: ThreadId.make("thread-browser"),
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
      }),
    );
    const encoded = JSON.stringify(payload);
    assert.doesNotMatch(encoded, /test-secret-that-must-not-enter-json-rpc/);
    assert.match(encoded, /CAFE_CODE_AGENT_BROWSER_MCP_AUTHORIZATION/);
    assert.match(encoded, /X-Cafe-Browser-Thread/);
    assert.match(encoded, /thread-browser/);
  });

  it("uses the stable structured compact prompt only when ultra caching is enabled", async () => {
    const calls: Array<{ method: "thread/start" | "thread/resume"; payload: unknown }> = [];
    const client = {
      raw: {
        request: (method: "thread/start" | "thread/resume", payload: unknown) => {
          calls.push({ method, payload });
          return Effect.succeed(makeThreadOpenResponse("fresh-thread"));
        },
      },
    };

    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-ultra-cache"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: undefined,
        autoCompactTokenLimit: 120_000,
        ultraCaching: true,
      }),
    );

    const payload = calls[0]?.payload as { readonly config?: Record<string, unknown> };
    assert.equal(payload.config?.compact_prompt, CODEX_ULTRA_CACHING_COMPACT_PROMPT);
    assert.equal(payload.config?.model_auto_compact_token_limit, 120_000);
  });

  it("propagates non-recoverable resume failures", async () => {
    const client = {
      raw: {
        request: (method: "thread/start" | "thread/resume", _payload: unknown) => {
          if (method === "thread/resume") {
            return Effect.fail(
              new CodexErrors.CodexAppServerRequestError({
                code: -32603,
                errorMessage: "timed out waiting for server",
              }),
            );
          }
          return Effect.succeed(makeThreadOpenResponse("fresh-thread"));
        },
      },
    };

    await assert.rejects(
      Effect.runPromise(
        openCodexThread({
          client,
          threadId: ThreadId.make("thread-1"),
          runtimeMode: "full-access",
          cwd: "/tmp/project",
          requestedModel: "gpt-5.3-codex",
          serviceTier: undefined,
          resumeThreadId: "stale-thread",
        }),
      ),
      (error: unknown) =>
        isCodexAppServerRequestError(error) &&
        error.errorMessage === "timed out waiting for server",
    );
  });
});

const makeTrimSnapshotRaw = (turns: ReadonlyArray<Record<string, unknown>>) => ({
  cwd: "/tmp/project",
  thread: {
    id: "thread-1",
    status: { type: "active" },
    // Codex 0.154.0 threads carry nullable model/effort/originator metadata.
    // Trimming only rewrites `turns`; release metadata must pass through.
    model: "gpt-6-astra",
    reasoningEffort: "low",
    originator: null,
    turns,
  },
});

describe("trimCodexThreadSnapshotForDecode", () => {
  it("returns the payload unchanged when it fits within the tail limit", () => {
    const raw = makeTrimSnapshotRaw([{ id: "t1", status: "completed", items: [] }]);
    const result = trimCodexThreadSnapshotForDecode(raw, { tailLimit: 8 });
    assert.strictEqual(result.value, raw);
    assert.equal(result.totalTurnCount, 1);
    assert.equal(result.keptTurnCount, 1);
  });

  it("keeps the tail, in-progress turns, and explicitly requested turns in upstream order", () => {
    const turns = Array.from({ length: 20 }, (_, index) => ({
      id: `t${index}`,
      status: index === 3 ? "inProgress" : "completed",
      items: [{ type: "userMessage", id: `m${index}`, content: [] }],
    }));
    const raw = makeTrimSnapshotRaw(turns);
    const result = trimCodexThreadSnapshotForDecode(raw, {
      tailLimit: 2,
      keepTurnIds: ["t7"],
    });
    const trimmed = result.value as { thread: { turns: ReadonlyArray<{ id: string }> } };
    assert.deepEqual(
      trimmed.thread.turns.map((turn) => turn.id),
      ["t3", "t7", "t18", "t19"],
    );
    assert.equal(result.totalTurnCount, 20);
    assert.equal(result.keptTurnCount, 4);
    // Thread metadata other than turns is preserved by reference.
    assert.equal((result.value as { cwd: string }).cwd, "/tmp/project");
    assert.deepEqual((result.value as { thread: { status: unknown } }).thread.status, {
      type: "active",
    });
    const trimmedThread = (
      result.value as {
        thread: { model: unknown; reasoningEffort: unknown; originator: unknown };
      }
    ).thread;
    assert.equal(trimmedThread.model, "gpt-6-astra");
    assert.equal(trimmedThread.reasoningEffort, "low");
    assert.equal(trimmedThread.originator, null);
    // The original payload is not mutated.
    assert.equal(raw.thread.turns.length, 20);
  });

  it("leaves payloads without a turns array untouched", () => {
    const raw = { thread: { id: "thread-1" } };
    const result = trimCodexThreadSnapshotForDecode(raw, { tailLimit: 1 });
    assert.strictEqual(result.value, raw);
    assert.equal(result.totalTurnCount, 0);
  });
});

describe("Codex private account notifications", () => {
  it("drops gateway login notifications before projection and native logging", () => {
    assert.equal(isCodexPrivateAccountNotification("account/gatewayOAuth/changed"), true);
    assert.equal(isCodexPrivateAccountNotification("account/updated"), false);
    assert.equal(isCodexPrivateAccountNotification("thread/attachment/updated"), false);
    assert.equal(isCodexPrivateAccountNotification("item/agentMessage/delta"), false);
    // Gateway login activity is account-level; it must never count as live
    // child conversation work for aggregate turn liveness either.
    assert.equal(
      isCodexChildConversationWorkNotification({
        method: "account/gatewayOAuth/changed",
        params: {
          providerId: "gateway-private-account",
          status: "inProgress",
          authUrl: "https://example.invalid/login?secret=private-token",
          error: null,
        },
      }),
      false,
    );
  });
});

it("leaves reasoning effort to the native default in thread and turn requests", async () => {
  const providerThreadId = "native-default-effort-thread";
  const fixtureBinary = "codex-default-effort-peer";
  const fixture = `
    const input = require("node:readline").createInterface({ input: process.stdin });
    input.on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      const write = (message) => process.stdout.write(JSON.stringify({ id, ...message }) + "\\n");
      const reject = (message) => write({ error: { code: -32602, message } });
      if (method === "initialize") {
        write({ result: { userAgent: "fixture", codexHome: process.cwd(),
          platformFamily: process.platform === "win32" ? "windows" : "unix", platformOs: process.platform } });
      } else if (method === "thread/start") {
        if (Object.hasOwn(params.config, "model_reasoning_effort")) return reject("unexpected thread effort");
        write({ result: ${JSON.stringify(makeThreadOpenResponse(providerThreadId))} });
      } else if (method === "turn/start") {
        if (Object.hasOwn(params, "effort") || params.collaborationMode?.settings.reasoning_effort !== null) {
          return reject("unexpected turn effort");
        }
        write({ result: { turn: { id: "native-default-effort-turn", status: "inProgress", items: [], error: null } } });
      }
    });
  `;

  await Effect.runPromise(
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const childSpawner = ChildProcessSpawner.make((command) =>
        ChildProcess.isStandardCommand(command) && command.command === fixtureBinary
          ? native.spawn(ChildProcess.make(process.execPath, ["-e", fixture], { shell: false }))
          : native.spawn(command),
      );
      const runtime = yield* makeCodexSessionRuntime({
        binaryPath: fixtureBinary,
        appServerCwd: tmpdir(),
        cwd: tmpdir(),
        threadId: ThreadId.make("native-default-effort"),
        runtimeMode: "full-access",
        effort: null,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childSpawner));
      yield* runtime.start();
      const result = yield* runtime.sendTurn({
        input: "Use native reasoning defaults.",
        effort: null,
        interactionMode: "default",
      });
      assert.equal(result.turnId, "native-default-effort-turn");
      yield* runtime.close;
    }).pipe(Effect.scoped, Effect.timeout("8 seconds"), Effect.provide(NodeServices.layer)),
  );
});
