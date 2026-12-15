import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { readCodexRolloutInterruption } from "./codexRolloutInterruption.ts";

const createdAt = "2026-01-02T01:00:00.000Z";
const completedAt = "2026-01-02T01:02:00.000Z";
const uuidTime = Date.parse(createdAt).toString(16).padStart(12, "0");
const sessionId = uuidTime.slice(0, 8) + "-" + uuidTime.slice(8) + "-7000-8000-0123456789ab";
const filename = `rollout-2026-01-01T17-00-00-${sessionId}.jsonl`;
const turnId = "exact-native-turn";
const successor = "successor-turn";

const record = (type: string, payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: completedAt, type, payload });
const aborted = (id = turnId, reason = "interrupted") =>
  record("event_msg", { turn_id: id, reason, type: "turn_aborted" });
const meta = (id = sessionId) =>
  record("session_meta", {
    id,
    timestamp: createdAt,
    unrelatedMetadata: " ".repeat(24 * 1024),
  });

it.each([
  [
    "verified exact abort in large rollout",
    meta(),
    [
      record("response_item", { text: "A".repeat(1024 * 1024 + 512) }),
      aborted(),
      record("event_msg", { type: "item_completed", turn_id: turnId }),
      "",
    ],
    completedAt,
  ],
  ["wrong session identity", meta(successor), [aborted(), ""], undefined],
  ["wrong turn identity", meta(), [aborted(successor), ""], undefined],
  ["different native reason", meta(), [aborted(turnId, "replaced"), ""], undefined],
  ["unterminated abort", meta(), [aborted()], undefined],
  ["malformed trailing row", meta(), [aborted(), "{", ""], undefined],
  [
    "later turn",
    meta(),
    [aborted(), record("event_msg", { type: "task_started", turn_id: successor }), ""],
    undefined,
  ],
  [
    "competing exact completion",
    meta(),
    [record("event_msg", { type: "task_complete", turn_id: turnId }), aborted(), ""],
    undefined,
  ],
] as const)("handles %s", async (_name, header, tail, expected) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cafe-codex-rollout-interruption-"));
  try {
    const folder = path.join(home, "sessions", "2026", "01", "01");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, filename), [header, ...tail].join("\n"));
    await expect(
      readCodexRolloutInterruption(home, {
        sessionId,
        turnId,
        earliestMs: Date.parse(createdAt),
        observedAtMs: Date.parse(completedAt),
      }),
    ).resolves.toBe(expected);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
