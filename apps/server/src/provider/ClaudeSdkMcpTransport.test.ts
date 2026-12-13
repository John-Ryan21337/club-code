// @effect-diagnostics nodeBuiltinImport:off
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { query, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import { makeClaudeStdoutBackpressure } from "./claudeStdoutBackpressure.ts";

describe("Claude SDK secure MCP initialization", () => {
  for (const accepted of [true, false]) {
    it(`keeps credentials off argv and requires CLI acknowledgement (${accepted})`, async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const events = new EventEmitter();
      let spawnOptions: SpawnOptions | undefined;
      let initializedServers: unknown;
      let promptSent = false;
      let pending = "";
      const servers = {
        club_browser: {
          type: "http" as const,
          url: "http://127.0.0.1:12345/mcp",
          headers: { Authorization: "Bearer test-only-capability" },
        },
      };
      stdin.on("data", (data: Buffer) => {
        pending += data.toString("utf8");
        let newline: number;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const frame = JSON.parse(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
          if (frame.type === "user") promptSent = true;
          if (frame.type === "control_request" && frame.request.subtype === "initialize") {
            initializedServers = frame.request.mcpServers;
            stdout.write(
              `${JSON.stringify({
                type: "control_response",
                response: {
                  subtype: "success",
                  request_id: frame.request_id,
                  response: {
                    commands: [],
                    models: [],
                    agents: [],
                    ...(accepted ? { mcp_servers_applied: true } : {}),
                  },
                },
              })}\n`,
            );
          }
        }
      });
      const session = query({
        prompt: "test prompt",
        options: {
          pathToClaudeCodeExecutable: "test-claude",
          mcpServersDelivery: "initialize",
          mcpServers: servers,
          spawnClaudeCodeProcess: (options) => {
            spawnOptions = options;
            return Object.assign(events, {
              stdin,
              stdout,
              killed: false,
              exitCode: null,
              kill: () => {
                stdout.end();
                events.emit("exit", 0, null);
                return true;
              },
            });
          },
        },
      });
      try {
        if (accepted) {
          expect((await session.initializationResult()).mcp_servers_applied).toBe(true);
        } else {
          await expect(session.initializationResult()).rejects.toThrow(/mcpServersDelivery/);
          expect(promptSent).toBe(false);
        }
        expect(initializedServers).toEqual(servers);
        expect(spawnOptions?.args.join(" ")).not.toContain("test-only-capability");
        expect(spawnOptions?.args).not.toContain("--mcp-config");
      } finally {
        session.close();
        stdin.destroy();
        stdout.destroy();
      }
    });
  }
});

it("propagates journal pressure upstream of the pinned SDK stdout pump", async () => {
  const recordCount = 256;
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const lines = require("node:readline").createInterface({ input: process.stdin });
    const write = (value) => new Promise((resolve) =>
      process.stdout.write(JSON.stringify(value) + "\\n", resolve)
    );
    lines.on("line", async (line) => {
      const frame = JSON.parse(line);
      if (frame.type !== "control_request") return;
      if (frame.request.subtype === "set_model") {
        process.stderr.write("started" + "\\n");
        for (let written = 0; written < ${recordCount}; written += 1) {
          await write({
            type: "stream_event",
            session_id: "synthetic-session",
            uuid: String(written),
            parent_tool_use_id: null,
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "x".repeat(16384) },
            },
          });
        }
        process.stderr.write("finished" + "\\n");
      }
      await write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: frame.request_id,
          response: { commands: [], models: [], agents: [] },
        },
      });
    });
  `,
    ],
    { shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  const handoff = makeClaudeStdoutBackpressure();
  const stdout = handoff.gate(child.stdout);
  const childClosed = once(child, "close");
  let childProgress = "";
  child.stderr.on("data", (chunk: Buffer) => {
    childProgress += chunk.toString();
  });
  const prompt = new PassThrough({ objectMode: true });
  const session = query({
    prompt: prompt as unknown as AsyncIterable<never>,
    options: {
      pathToClaudeCodeExecutable: "fixture",
      spawnClaudeCodeProcess: () => ({
        stdin: child.stdin,
        stdout,
        get killed() {
          return child.killed;
        },
        get exitCode() {
          return child.exitCode;
        },
        get signalCode() {
          return child.signalCode;
        },
        kill: child.kill.bind(child),
        on: child.on.bind(child),
        once: child.once.bind(child),
        off: child.off.bind(child),
      }),
    },
  });

  try {
    await session.initializationResult();
    handoff.hold();
    let confirmed = false;
    const progress = once(child.stderr, "data");
    const control = session.setModel("synthetic-model").then(() => {
      confirmed = true;
    });
    // SDK shutdown rejects outstanding controls if a test assertion fails.
    void control.catch(() => {});
    await progress;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(childProgress.trim()).toBe("started");
    expect(confirmed).toBe(false);
    handoff.release();

    await control;
    const received: string[] = [];
    const messages = session[Symbol.asyncIterator]();
    while (received.length < recordCount) {
      const next = await messages.next();
      if (next.done) break;
      if (next.value.type === "stream_event") received.push(next.value.uuid);
    }
    expect(received).toEqual(Array.from({ length: recordCount }, (_, index) => String(index)));
    expect(childProgress).toContain("finished");
    expect(child.exitCode).toBeNull();
  } finally {
    session.close();
    prompt.destroy();
    stdout.destroy();
    child.kill();
    await childClosed;
  }
});
