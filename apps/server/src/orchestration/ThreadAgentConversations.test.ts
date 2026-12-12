import {
  AGENT_CONVERSATION_ENTRY_LIMIT,
  GetThreadAgentConversationsResult,
  ProjectId,
  ThreadId,
} from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { makeThreadAgentConversationQuery } from "./ThreadAgentConversations.ts";

const projectId = ProjectId.make("project-agent-groups");
const threadId = ThreadId.make("thread-agent-parent");
const otherThread = ThreadId.make("thread-other-parent");
const createdAt = "2026-12-12T12:00:00.000Z";

const decodeResult = Schema.decodeUnknownSync(GetThreadAgentConversationsResult);

const codex = (id: string, kind: string, path = "/root/reviewer") => ({
  itemType: "collab_agent_tool_call",
  data: {
    threadId: "codex-root",
    item: { type: "subAgentActivity", agentThreadId: id, agentPath: path, kind },
  },
});

const claude = (taskId: string, taskType: string) => ({
  taskId,
  taskType,
  observed: { providerObserved: true, activityType: "agent", toolId: taskId },
});

const legacy = (tool: string, receiver: string) => ({
  itemType: "collab_agent_tool_call",
  data: {
    item: {
      type: "collabAgentToolCall",
      tool,
      status: "completed",
      senderThreadId: "codex-root",
      receiverThreadIds: [receiver],
    },
  },
});

it.layer(SqlitePersistenceMemory)("Thread agent conversations", (it) => {
  it.effect("groups only native creations and reads exact scoped child activity", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const read = makeThreadAgentConversationQuery(sql);
      yield* sql`
        INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${projectId}, 'Project', 'example', '[]', ${createdAt}, ${createdAt})
      `;
      for (const id of [threadId, otherThread]) {
        yield* sql`
          INSERT INTO projection_threads
            (thread_id, project_id, title, model_selection_json, created_at, updated_at)
          VALUES (${id}, ${projectId}, 'Parent', '{}', ${createdAt}, ${createdAt})
        `;
      }

      const activity = (id: string, kind: string, payload: unknown, parent = threadId) => sql`
        INSERT INTO projection_thread_activities
          (activity_id, thread_id, turn_id, kind, tone, summary, payload_json, created_at)
        VALUES
          (${id}, ${parent}, 'turn', ${kind}, 'info', 'Agent activity', ${JSON.stringify(payload)}, ${createdAt})
      `;
      yield* activity("codex-spawn", "tool.completed", codex("codex-child", "started"));
      yield* activity("codex-replay", "tool.completed", codex("codex-child", "started"));
      yield* activity("codex-root", "tool.completed", codex("codex-root", "started", "/root"));
      yield* activity(
        "codex-interaction",
        "tool.completed",
        codex("codex-interaction", "interacted"),
      );
      yield* activity(
        "unrelated-create",
        "tool.completed",
        codex("elsewhere", "started"),
        otherThread,
      );
      yield* activity("task-start", "task.started", {
        ...claude("claude-child", "local_agent"),
        detail: "Reviewer",
      });
      yield* activity("shell-start", "task.started", claude("claude-shell", "local_bash"));
      yield* activity("agent-result", "task.completed", {
        taskId: "claude-child",
        detail: "Review completed",
      });
      yield* activity("agent-progress", "task.progress", {
        taskId: "claude-child",
        detail: "Checking data",
      });
      const clippedPrefix = "a".repeat(AGENT_CONVERSATION_ENTRY_LIMIT - 2);
      yield* activity("agent-long-progress", "task.progress", {
        taskId: "claude-child",
        detail: clippedPrefix + "\u{1F680} More data",
      });
      yield* activity("unrelated-progress", "task.progress", {
        taskId: "claude-shell",
        detail: "Shell output",
      });
      yield* activity("plain-text", "turn.plan.updated", codex("forged", "started"));

      yield* activity("legacy-spawn", "tool.completed", legacy("spawnAgent", "legacy-child"));
      yield* activity("legacy-wait", "tool.completed", legacy("wait", "unknown-child"));
      yield* sql`
        INSERT INTO projection_thread_messages
          (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at)
        VALUES
          ('child-output', ${threadId}, 'turn', 'assistant', 'Child answer', 0, ${createdAt}, ${createdAt}),
          ('other-output', ${otherThread}, 'turn', 'assistant', 'Other thread', 0, ${createdAt}, ${createdAt})
      `;
      yield* activity("reply", "agent.conversation.reply", {
        childId: "codex-child",
        messageId: "child-output",
      });
      yield* activity("cross-thread", "agent.conversation.reply", {
        childId: "codex-child",
        messageId: "other-output",
      });
      yield* activity("other-child-reply", "agent.conversation.reply", {
        childId: "unknown-child",
        messageId: "child-output",
      });

      const scope = { projectId, threadId };
      const list = yield* read(scope);
      assert.deepStrictEqual(decodeResult(list), list);
      assert.strictEqual(list.kind, "list");
      if (list.kind !== "list") return;
      assert.deepStrictEqual(
        list.children.map((child) => [child.id, child.turnId]),
        [
          ["claude-child", "turn"],
          ["legacy-child", "turn"],
          ["codex-child", "turn"],
        ],
      );

      const codexChild = yield* read({
        ...scope,
        child: { provider: "codex", id: "codex-child", activityId: "codex-spawn" },
      });
      assert.strictEqual(codexChild.kind, "detail");
      if (codexChild.kind !== "detail") return;
      assert.deepStrictEqual(
        codexChild.entries.map((entry) => entry.text),
        ["Child answer"],
      );

      const claudeChild = yield* read({
        ...scope,
        child: { provider: "claudeAgent", id: "claude-child", activityId: "task-start" },
      });
      assert.strictEqual(claudeChild.kind, "detail");
      if (claudeChild.kind !== "detail") return;
      assert.deepStrictEqual(
        claudeChild.entries.slice(0, 2).map((entry) => entry.text),
        ["Review completed", "Checking data"],
      );
      assert.strictEqual(claudeChild.entries.length, 3);
      const clippedEntry = claudeChild.entries[2]?.text;
      assert.strictEqual(clippedEntry?.length, AGENT_CONVERSATION_ENTRY_LIMIT - 1);
      assert.strictEqual(clippedEntry?.slice(-2), "a\u2026");
      assert.strictEqual(clippedEntry?.isWellFormed(), true);
      assert.deepStrictEqual(decodeResult(claudeChild), claudeChild);

      assert.deepStrictEqual(
        yield* read({ ...scope, projectId: ProjectId.make("other-project") }),
        { kind: "unavailable" },
      );
      for (const id of ["unknown-child", "elsewhere"]) {
        assert.deepStrictEqual(
          yield* read({ ...scope, child: { provider: "codex", id, activityId: "codex-spawn" } }),
          {
            kind: "unavailable",
          },
        );
      }

      for (let index = 0; index < 21; index++) {
        const id = "worker-" + String(index).padStart(2, "0");
        yield* activity(id, "task.started", claude(id, "local_agent"));
      }
      const page = yield* read(scope);
      if (page.kind !== "list" || !page.nextBefore) return assert.fail("Expected an older page");
      const older = yield* read({ ...scope, before: page.nextBefore });
      assert.strictEqual(older.kind, "list");
      if (older.kind === "list") {
        assert.strictEqual(
          older.children.some((child) => child.id === "worker-00"),
          true,
        );
        const seen = new Set(page.children.map((child) => child.id));
        assert.strictEqual(
          older.children.some((child) => seen.has(child.id)),
          false,
        );
      }

      // Fill the newest part of history with events that did not create agents.
      // The bounded scan gives the caller a cursor past the irrelevant events.
      for (let index = 0; index < 256; index++) {
        const id = "zz-tool-" + String(index).padStart(3, "0");
        yield* activity(id, "tool.completed", { itemType: "command_execution" });
        yield* activity(id + "-task", "task.started", claude(id, "local_bash"));
      }
      const sparse = yield* read(scope);
      if (sparse.kind !== "list" || !sparse.nextBefore) return assert.fail("Expected scan cursor");
      assert.deepStrictEqual(sparse.children, []);
      const resumed = yield* read({ ...scope, before: sparse.nextBefore });
      assert.strictEqual(resumed.kind, "list");
      if (resumed.kind === "list") assert.strictEqual(resumed.children[0]?.id, "worker-20");

      yield* sql`UPDATE projection_threads SET deleted_at = ${createdAt} WHERE thread_id = ${threadId}`;
      assert.deepStrictEqual(yield* read(scope), { kind: "unavailable" });
    }),
  );
});
