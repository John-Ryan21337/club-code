const assert = require("node:assert/strict");
const readline = require("node:readline");

const [provider, scenario, ...args] = process.argv.slice(2);
const sessionId = "fake-acp-session";
const secret = "fake-private-provider-diagnostic";
let promptId;
let prompt;
let mode = provider === "gemini" ? "old-mode" : "observe";
let authenticated = provider === "gemini";
const permissionReply = "permission-reply";
const terminalReply = "terminal-reply";

if (provider === "gemini") assert.deepEqual(args, ["acp"]);
if (provider === "grok") {
  assert.deepEqual(args, [
    "--no-auto-update",
    "--sandbox",
    "read-only",
    "--permission-mode",
    "default",
    "agent",
    "--no-leader",
    "stdio",
  ]);
}
if (provider === "axiom") {
  assert.deepEqual(args, [
    "acp",
    "--frontend",
    "cli",
    ...(process.platform === "darwin" ? ["--no-keychain-ui"] : []),
  ]);
}
assert.equal(process.env.CLUB_AUTH_SECRET, undefined);
assert.equal(process.env.OPENAI_API_KEY, undefined);

const frame = (body) => `${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`;
const send = (body) => process.stdout.write(frame(body));
const response = (id, result) => send({ id, result });
const update = (text, id = sessionId) => ({
  method: "session/update",
  params: {
    sessionId: id,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  },
});

const geminiOptions = () => [
  {
    id: "mode",
    category: "mode",
    type: "select",
    name: "Mode",
    currentValue: mode,
    options: [{ value: "default", name: "Approval required" }],
  },
  {
    id: "model",
    category: "model",
    type: "select",
    name: "Model",
    currentValue: "fixture-model",
    options: [{ value: "fixture-model", name: "Fixture model" }],
  },
];

const setup = () => ({
  ...(provider === "gemini" ? { configOptions: geminiOptions() } : {}),
  ...(provider === "axiom"
    ? {
        modes: {
          currentModeId: mode,
          availableModes: [{ id: "confirm", name: "Approval required" }],
        },
      }
    : {}),
});

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const message = JSON.parse(line);
  const { method, id, params } = message;
  switch (method) {
    case "initialize":
      assert.equal(params.protocolVersion, 1);
      assert.equal(params.clientCapabilities.terminal, false);
      assert.deepEqual(params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false });
      if (provider === "axiom") {
        assert.equal(params.clientCapabilities._meta.axiom.features.commandInvocation, 1);
      }
      if (scenario === "version") {
        response(id, { protocolVersion: 2 });
        break;
      }
      if (scenario === "sandbox") {
        process.stderr.write(`warning: sandbox could not be `);
        process.stderr.write(`applied: ${secret}\n`);
      }
      response(id, {
        protocolVersion: 1,
        agentInfo: { name: "antigravity-acp" },
        agentCapabilities: {
          loadSession: true,
          ...(provider === "axiom"
            ? {
                _meta: {
                  axiom: { protocolVersion: "0.2", features: { account: 2, commandInvocation: 1 } },
                },
              }
            : {}),
        },
        authMethods:
          provider === "grok" ? [{ id: "cached_token", type: "agent" }, { id: "interactive" }] : [],
      });
      break;
    case "authenticate":
      assert.equal(provider, "grok");
      assert.deepEqual(params, { methodId: "cached_token" });
      authenticated = true;
      response(id, {});
      break;
    case "_axiom/account/status":
      assert.equal(provider, "axiom");
      authenticated = true;
      response(id, {
        status: {
          state: "valid",
          account: { id: scenario === "other-account" ? "changed-account" : secret },
        },
      });
      break;
    case "session/new":
    case "session/load":
      assert.equal(authenticated, true);
      assert.equal(params.cwd, process.cwd());
      assert.deepEqual(params.mcpServers, []);
      if (scenario === "auth-required") {
        send({ id, error: { code: -32000, message: secret, data: { secret } } });
        break;
      }
      if (method === "session/load") {
        assert.equal(params.sessionId, sessionId);
        send(update("history replay must not stream"));
        response(id, setup());
      } else {
        response(id, { ...setup(), sessionId });
      }
      break;
    case "session/set_config_option":
      assert.equal(provider, "gemini");
      assert.deepEqual(params, { sessionId, configId: "mode", value: "default" });
      mode = "default";
      response(id, setup());
      if (scenario === "unsafe-setup") {
        mode = "unsafe";
        send({
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "config_option_update", ...setup() } },
        });
      }
      break;
    case "session/set_mode":
      assert.equal(provider, "axiom");
      assert.deepEqual(params, { sessionId, modeId: "confirm" });
      mode = "confirm";
      response(id, {});
      break;
    case "session/prompt": {
      assert.equal(params.sessionId, sessionId);
      assert.equal(params.prompt.length, 1);
      assert.equal(params.prompt[0].type, "text");
      assert.equal(
        mode,
        provider === "gemini" ? "default" : provider === "axiom" ? "confirm" : "observe",
      );
      prompt = params.prompt[0].text;
      promptId = id;
      if (prompt === "hold" || prompt === "ignore-cancel") break;
      if (prompt === "die") {
        process.exitCode = 7;
        input.close();
        process.stdin.destroy();
        break;
      }
      if (prompt === "malformed") {
        process.stdout.write(`{${secret}\n`);
        break;
      }
      if (prompt === "oversized") {
        process.stdout.write("x".repeat(1024 * 1024 + 1));
        break;
      }
      if (prompt === "invalid-outcome") {
        response(id, { stopReason: secret });
        break;
      }
      if (prompt === "downgrade") {
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "current_mode_update", currentModeId: "full_access" },
          },
        });
        break;
      }
      if (prompt === "permission") {
        send({
          id: permissionReply,
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { title: secret },
            options: [{ kind: "allow_always", optionId: "auto" }],
          },
        });
        send({
          id: terminalReply,
          method: "terminal/create",
          params: { sessionId, command: secret },
        });
        break;
      }
      const expected = Buffer.from(frame(update(`reply: ${prompt} 🌿`)));
      // Split the multibyte character between writes so a frame parser can't decode chunks independently.
      const offset = expected.indexOf(Buffer.from("🌿")) + 1;
      process.stdout.write(expected.subarray(0, offset));
      process.stdout.write(
        Buffer.concat([
          expected.subarray(offset),
          Buffer.from(
            frame(update("wrong native session", "other-native-id")) +
              frame({ id, result: { stopReason: "end_turn" } }) +
              frame(update("late update after response")),
          ),
        ]),
      );
      break;
    }
    case "session/cancel":
      assert.equal(params.sessionId, sessionId);
      assert.equal(prompt === "hold" || prompt === "ignore-cancel", true);
      if (prompt === "hold") response(promptId, { stopReason: "cancelled" });
      break;
    case undefined:
      if (id === permissionReply)
        assert.deepEqual(message.result, { outcome: { outcome: "cancelled" } });
      else if (id === terminalReply) {
        assert.equal(message.error.code, -32601);
        send(update("permission and terminal request denied"));
        response(promptId, { stopReason: "end_turn" });
      } else assert.fail("Unexpected response ID");
      break;
    default:
      assert.fail("Unexpected method");
  }
});
