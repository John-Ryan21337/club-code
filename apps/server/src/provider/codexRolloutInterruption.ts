import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";

const SESSION_UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MAX_DAY_ENTRIES = 1024;
const HEADER_BYTES = 64 * 1024;
const TAIL_BYTES = 1024 * 1024;
const DAY_MS = 86_400_000;
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface CodexRolloutInterruptionTarget {
  readonly sessionId: string;
  readonly turnId: string;
  readonly earliestMs: number;
  readonly observedAtMs: number;
}

function asObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function parseLine(line: Uint8Array) {
  const record = asObject(JSON.parse(decoder.decode(line)) as unknown);
  const payload = asObject(record?.payload);
  if (!record || typeof record.type !== "string" || !payload) {
    throw new Error("Invalid Codex rollout record.");
  }
  return { type: record.type, at: record.timestamp, payload };
}

async function findRollout(root: string, id: string, sessionMs: number) {
  const matches: string[] = [];
  for (const offset of [-DAY_MS, 0, DAY_MS]) {
    const date = new Date(sessionMs + offset).toISOString().slice(0, 10);
    const parts = date.split("-");
    let day = root;
    let exists = true;
    for (const part of parts) {
      day = path.join(day, part);
      const stat = await fs.lstat(day).catch((error: unknown) => {
        if (asObject(error)?.code === "ENOENT") return;
        throw error;
      });
      if (stat === undefined) {
        exists = false;
        break;
      }
      if (!stat.isDirectory() || (await fs.realpath(day)) !== day) return;
    }
    if (!exists) continue;
    const directory = await fs.opendir(day);
    let read = 0;
    const prefix = "rollout-" + date + "T";
    const suffix = "-" + id + ".jsonl";
    for await (const entry of directory) {
      if (++read > MAX_DAY_ENTRIES) return;
      if (!entry.name.endsWith(suffix)) continue;
      const time = entry.name.slice(prefix.length, -suffix.length);
      if (!entry.isFile() || !entry.name.startsWith(prefix) || !/^\d\d-\d\d-\d\d$/u.test(time))
        return;
      matches.push(path.join(day, entry.name));
      if (matches.length > 1) return;
    }
  }
  return matches[0];
}

function readInterruption(
  tail: Buffer,
  truncated: boolean,
  target: CodexRolloutInterruptionTarget,
): string | undefined {
  let cursor = 0;
  if (truncated) {
    cursor = tail.indexOf(10) + 1;
    if (cursor === 0) return;
  }
  let interruption: string | undefined;
  let latestStartedTurn: string | undefined;
  while (cursor < tail.length) {
    const end = tail.indexOf(10, cursor);
    if (end < 0) return;
    const record = parseLine(tail.subarray(cursor, end));
    cursor = end + 1;
    if (
      interruption &&
      (record.type !== "event_msg" ||
        record.payload.type !== "item_completed" ||
        record.payload.turn_id !== target.turnId)
    )
      return;
    if (record.type !== "event_msg") continue;
    const { type, turn_id: turnId, reason } = record.payload;
    if (typeof type !== "string") return;
    switch (type) {
      case "thread_rolled_back":
      case "entered_review_mode":
      case "exited_review_mode":
      case "context_compacted":
        latestStartedTurn = "";
        break;
      case "task_started":
      case "turn_started":
        latestStartedTurn = typeof turnId === "string" ? turnId : "";
        break;
      case "task_complete":
      case "turn_complete":
        if (interruption || turnId === target.turnId) return;
        break;
      case "turn_aborted": {
        if (interruption) return;
        if (turnId !== target.turnId) break;
        if (
          (latestStartedTurn !== undefined && latestStartedTurn !== target.turnId) ||
          reason !== "interrupted" ||
          typeof record.at !== "string" ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(record.at)
        )
          return;
        const at = Date.parse(record.at);
        if (!Number.isFinite(at) || at < target.earliestMs || at > target.observedAtMs) return;
        interruption = new Date(at).toISOString();
        break;
      }
      case "error":
        if (interruption || turnId === target.turnId) return;
        break;
      default:
        if (interruption && typeof turnId === "string" && turnId !== target.turnId) return;
    }
  }
  return interruption;
}

/**
 * Only the first session_meta is this rollout's identity. A fork can contain
 * other session_meta records later in the file. Codex CLI 0.177.3 uses local
 * date directories and records UTC timestamps on JSONL records.
 */
export async function readCodexRolloutInterruption(
  sharedHome: string,
  target: CodexRolloutInterruptionTarget,
): Promise<string | undefined> {
  if (!SESSION_UUID_V7.test(target.sessionId)) return;
  const sessionMs = Number.parseInt(target.sessionId.slice(0, 13).replace("-", ""), 16);
  if (sessionMs > target.earliestMs) return;
  try {
    const root = path.join(await fs.realpath(sharedHome), "sessions");
    if ((await fs.realpath(root)) !== root) return;
    const rollout = await findRollout(root, target.sessionId, sessionMs);
    if (!rollout || (await fs.realpath(rollout)) !== rollout) return;
    const before = await fs.lstat(rollout, { bigint: true });
    if (!before.isFile()) return;
    const file = await fs.open(
      rollout,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat({ bigint: true });
      if (
        !stat.isFile() ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.size > BigInt(Number.MAX_SAFE_INTEGER)
      )
        return;
      const size = Number(stat.size);
      const head = Buffer.alloc(Math.min(size, HEADER_BYTES));
      const { bytesRead: headerRead } = await file.read(head, 0, head.length, 0);
      const end = head.indexOf(10);
      if (headerRead !== head.length || end < 0) return;
      const meta = parseLine(head.subarray(0, end));
      const created =
        typeof meta.payload.timestamp === "string" ? Date.parse(meta.payload.timestamp) : NaN;
      if (
        meta.type !== "session_meta" ||
        meta.payload.id !== target.sessionId ||
        !Number.isFinite(created) ||
        Math.abs(created - sessionMs) >= DAY_MS
      )
        return;
      const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
      const offset = size - tail.length;
      const { bytesRead } = await file.read(tail, 0, tail.length, offset);
      if (bytesRead !== tail.length) return;
      const interruption = readInterruption(tail, offset > 0, target);
      const after = await fs.lstat(rollout, { bigint: true });
      if (
        (await fs.realpath(rollout)) !== rollout ||
        !after.isFile() ||
        after.dev !== stat.dev ||
        after.ino !== stat.ino ||
        after.size !== stat.size ||
        after.mtimeNs !== stat.mtimeNs ||
        after.ctimeNs !== stat.ctimeNs
      )
        return;
      return interruption;
    } finally {
      await file.close();
    }
  } catch {
    // Unavailable or inconclusive native evidence does not change a turn.
    return;
  }
}
