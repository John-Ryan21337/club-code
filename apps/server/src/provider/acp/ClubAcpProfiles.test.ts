import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  CLUB_ACP_DEFAULT_MODEL,
  type ClubAcpDriver,
  resolveClubAcpExecutable,
  resolveClubAcpLaunch,
} from "./ClubAcpProfiles.ts";

const launchSettings = {
  binaryPath: process.execPath,
  runtimeMode: "approval-required",
} as const;

// The peer responses are synthetic subsets of the provider wire formats in Cafe
// 78144896. They never use a real account, launch a provider, or make inference calls.
const geminiInitialize = { protocolVersion: 1, agentInfo: { name: "antigravity-acp" } };
const grokInitialize = {
  protocolVersion: 1,
  authMethods: [{ id: "cached_token" }, { id: "xai.api_key" }],
};
const axiomInitialize = {
  protocolVersion: 1,
  agentCapabilities: {
    _meta: { axiom: { protocolVersion: "0.2", features: { account: 2, commandInvocation: 1 } } },
  },
};

function selector(id: string, category: string, currentValue: string, values: readonly string[]) {
  return {
    id,
    name: id,
    type: "select",
    category,
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  };
}

function geminiSetup(mode: string, model: string, effort: string, efforts: readonly string[]) {
  return {
    configOptions: [
      selector("native-mode", "mode", mode, ["default", "auto"]),
      selector("native-model", "model", model, ["gemini-4-neon", "gemini-4-carbon"]),
      selector("native-thinking", "thought_level", effort, efforts),
    ],
  };
}

const axiomSetup = {
  modes: {
    availableModes: [{ id: "confirm" }, { id: "full_access" }],
    currentModeId: "full_access",
  },
  configOptions: [
    selector("model", "model", "axiom-model", ["axiom-model"]),
    selector("thinking", "thought_level", "medium", ["medium", "high"]),
  ],
};

const grokSetup = {
  models: {
    currentModelId: "grok-first",
    availableModels: [
      { modelId: "grok-first", name: "Grok First", _meta: { unused: "private" } },
      { modelId: "grok-second", name: "Grok Second" },
    ],
  },
};

describe("Club ACP executable admission", () => {
  it("resolves a regular executable without running a version probe", async () => {
    await expect(resolveClubAcpExecutable(process.execPath)).resolves.toBe(
      await realpath(process.execPath),
    );
    for (const path of [
      "agy",
      "",
      process.cwd(),
      join(dirname(process.execPath), "missing-acp.exe"),
      `${process.execPath}\n`,
    ]) {
      await expect(resolveClubAcpExecutable(path)).rejects.toThrow(
        "Set an absolute path to the installed CLI executable.",
      );
    }
  });

  it.skipIf(process.platform !== "win32")(
    "refuses Windows shims, network paths, and streams",
    async () => {
      for (const path of [
        "C:\\grok.cmd",
        "\\\\host\\share\\grok.exe",
        "\\\\?\\C:\\grok.exe",
        "C:\\grok.exe:other.exe",
        "C:grok.exe",
      ]) {
        await expect(resolveClubAcpExecutable(path)).rejects.toThrow(
          "Set an absolute path to the installed CLI executable.",
        );
      }
    },
  );

  it.each(["gemini", "grok", "axiom"] satisfies ClubAcpDriver[])(
    "requires Supervised chat for %s",
    async (driver) => {
      for (const modes of [
        { runtimeMode: "full-access" },
        { runtimeMode: "auto-accept-edits" },
        { interactionMode: "auto" },
        { interactionMode: "plan" },
      ] as const) {
        await expect(resolveClubAcpLaunch(driver, { ...launchSettings, ...modes })).rejects.toThrow(
          "Select Supervised chat",
        );
      }
      for (const override of [
        { approvalPolicy: "never" },
        { sandboxMode: "danger-full-access" },
        { additionalDirectories: [process.cwd()] },
      ] as const) {
        await expect(
          resolveClubAcpLaunch(driver, { ...launchSettings, ...override }),
        ).rejects.toThrow("Use this provider's default approval settings");
      }
      const launch = await resolveClubAcpLaunch(driver, launchSettings);
      expect(() => launch.validatePrompt(" \n /login")).toThrow(
        "Run CLI commands in the provider terminal.",
      );
      expect(() => launch.validatePrompt("Explain the `/login` command.")).not.toThrow();
    },
  );
});

describe("Gemini ACP profile", () => {
  it("uses the standalone CLI and keeps unrelated credentials out of the process environment", async () => {
    const launch = await resolveClubAcpLaunch("gemini", {
      ...launchSettings,
      environment: {
        HOME: "fixture-home",
        PATH: "fixture-path",
        AGY_CLI_DISABLE_AUTO_UPDATE: "false",
        ANTHROPIC_API_KEY: "other-provider-key",
        GROK_HOME: "other-provider-home",
        NODE_OPTIONS: "--require untrusted-script",
      },
    });
    expect(launch.args).toEqual(["acp"]);
    expect(launch.environment).toEqual({
      HOME: "fixture-home",
      PATH: "fixture-path",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    const request = vi.fn(async () => ({}));
    await expect(launch.prepareSession?.(geminiInitialize, request)).resolves.toBeUndefined();
    await expect(
      launch.prepareSession?.({ agentInfo: { name: "wrong" } }, request),
    ).rejects.toThrow("standalone Antigravity");
    expect(request).not.toHaveBeenCalled();
  });

  it("confirms approval and applies the new model's advertised thinking level", async () => {
    const launch = await resolveClubAcpLaunch("gemini", launchSettings);
    const initial = geminiSetup("auto", "gemini-4-neon", "low", ["low", "extra"]);
    const request = vi
      .fn()
      .mockResolvedValueOnce(geminiSetup("default", "gemini-4-neon", "low", ["low", "extra"]))
      .mockResolvedValueOnce(geminiSetup("default", "gemini-4-carbon", "low", ["low", "high"]))
      .mockResolvedValueOnce(geminiSetup("default", "gemini-4-carbon", "high", ["low", "high"]));
    await expect(
      launch.applySelection(
        "thread-gemini",
        initial,
        {
          model: "gemini-4-carbon",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
        request,
      ),
    ).resolves.toBe("gemini-4-carbon");
    expect(request.mock.calls).toEqual([
      [
        "session/set_config_option",
        { sessionId: "thread-gemini", configId: "native-mode", value: "default" },
      ],
      [
        "session/set_config_option",
        { sessionId: "thread-gemini", configId: "native-model", value: "gemini-4-carbon" },
      ],
      [
        "session/set_config_option",
        { sessionId: "thread-gemini", configId: "native-thinking", value: "high" },
      ],
    ]);
    expect(() =>
      launch.validateSessionUpdate?.({
        sessionUpdate: "config_option_update",
        ...initial,
      }),
    ).toThrow("did not confirm its approval mode");
  });

  it("rejects ambiguous or stale mode advertisements and an unknown model", async () => {
    const launch = await resolveClubAcpLaunch("gemini", launchSettings);
    const unsafe = geminiSetup("auto", "gemini-4-neon", "low", ["low"]);
    const request = vi.fn(async () => unsafe);
    await expect(launch.applySelection("gemini", unsafe, undefined, request)).rejects.toThrow(
      "did not confirm its approval mode",
    );
    await expect(
      launch.applySelection(
        "gemini",
        {
          configOptions: [
            ...unsafe.configOptions,
            selector("native-mode-2", "mode", "default", ["default"]),
          ],
        },
        undefined,
        request,
      ),
    ).rejects.toThrow("did not confirm its approval mode");
    await expect(
      launch.applySelection(
        "gemini",
        geminiSetup("default", "gemini-4-neon", "low", ["low"]),
        {
          model: "not-offered",
        },
        request,
      ),
    ).rejects.toThrow("did not offer the selected model");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("Grok Build ACP profile", () => {
  it("pins its read-only sandbox and authenticates only with its advertised cached login", async () => {
    const launch = await resolveClubAcpLaunch("grok", {
      ...launchSettings,
      sandboxMode: "read-only",
      environment: { GROK_HOME: "fixture-home", XAI_API_KEY: "ignored-key" },
    });
    expect(launch.args).toEqual([
      "--no-auto-update",
      "--sandbox",
      "read-only",
      "--permission-mode",
      "default",
      "agent",
      "--no-leader",
      "stdio",
    ]);
    expect(launch.environment).toEqual({ GROK_HOME: "fixture-home" });
    const request = vi.fn(async () => ({}));
    await expect(launch.prepareSession?.(grokInitialize, request)).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledExactlyOnceWith("authenticate", { methodId: "cached_token" });
    request.mockClear();
    await expect(
      launch.prepareSession?.({ authMethods: [{ id: "cached_token", type: "terminal" }] }, request),
    ).rejects.toThrow("Sign in to Grok Build");
    expect(request).not.toHaveBeenCalled();
    expect(launch.startupStderrIssue?.("warning: sandbox could not be applied: private path")).toBe(
      "Grok Build could not start its read-only sandbox. Check the CLI sandbox requirements.",
    );
    expect(launch.startupStderrIssue?.("unrelated diagnostic")).toBeUndefined();
  });

  it("uses the legacy model setter only for advertised model IDs", async () => {
    const launch = await resolveClubAcpLaunch("grok", launchSettings);
    const request = vi.fn(async () => ({}));
    await expect(
      launch.applySelection("grok", grokSetup, { model: CLUB_ACP_DEFAULT_MODEL }, request),
    ).resolves.toBe("grok-first");
    await expect(
      launch.applySelection("grok", grokSetup, { model: "grok-second" }, request),
    ).resolves.toBe("grok-second");
    expect(request).toHaveBeenCalledExactlyOnceWith("session/set_model", {
      sessionId: "grok",
      modelId: "grok-second",
    });
    await expect(
      launch.applySelection(
        "grok",
        { models: { availableModels: [{ modelId: "one" }, { modelId: "one" }] } },
        { model: "one" },
        request,
      ),
    ).rejects.toThrow("did not offer the selected model");
    expect(request).toHaveBeenCalledTimes(1);
    await expect(
      launch.applySelection("grok", grokSetup, { model: "grok-second" }, async () => ({
        models: { currentModelId: "grok-first" },
      })),
    ).rejects.toThrow("did not confirm the selected model");
  });
});

describe("Axiom ACP profile", () => {
  it("admits the CLI frontend only after negotiated protocol and a valid native account", async () => {
    const launch = await resolveClubAcpLaunch("axiom", launchSettings);
    expect(launch.args).toEqual([
      "acp",
      "--frontend",
      "cli",
      ...(process.platform === "darwin" ? ["--no-keychain-ui"] : []),
    ]);
    expect(launch.clientCapabilities).toEqual(axiomInitialize.agentCapabilities);
    const request = vi.fn(async () => ({
      status: { state: "valid", account: { id: "fixture-account" } },
    }));
    await expect(launch.prepareSession?.(axiomInitialize, request)).resolves.toEqual({
      accountScope: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(request).toHaveBeenCalledExactlyOnceWith("_axiom/account/status", {});
    request.mockClear();
    await expect(launch.prepareSession?.({}, request)).rejects.toThrow("Update AxiomCLI");
    expect(request).not.toHaveBeenCalled();
    await expect(
      launch.prepareSession?.(axiomInitialize, async () => ({ status: { state: "expired" } })),
    ).rejects.toThrow("Sign in to AxiomCLI");
  });

  it("sets and monitors its native confirmation mode", async () => {
    const launch = await resolveClubAcpLaunch("axiom", launchSettings);
    const request = vi.fn(async () => ({}));
    await expect(
      launch.applySelection("axiom", axiomSetup, { model: "axiom-model" }, request),
    ).resolves.toBe("axiom-model");
    expect(request).toHaveBeenCalledExactlyOnceWith("session/set_mode", {
      sessionId: "axiom",
      modeId: "confirm",
    });
    expect(() =>
      launch.validateSessionUpdate?.({
        sessionUpdate: "current_mode_update",
        currentModeId: "full_access",
      }),
    ).toThrow("did not confirm its approval mode");
    await expect(
      launch.applySelection(
        "axiom",
        { ...axiomSetup, modes: { availableModes: [{ id: "full_access" }] } },
        undefined,
        request,
      ),
    ).rejects.toThrow("did not confirm its approval mode");
  });
});
