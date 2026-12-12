import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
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
        "C:\\provider.cmd",
        "\\\\host\\share\\provider.exe",
        "\\\\?\\C:\\provider.exe",
        "C:\\provider.exe:other.exe",
        "C:provider.exe",
      ]) {
        await expect(resolveClubAcpExecutable(path)).rejects.toThrow(
          "Set an absolute path to the installed CLI executable.",
        );
      }
    },
  );

  it.each(["gemini", "axiom"] satisfies ClubAcpDriver[])(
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
        CLI_AUTH_HOME: "other-provider-home",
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
      launch.applySelection("axiom", axiomSetup, { model: "axiom-model" }, request, async () => ({
        sessionUpdate: "current_mode_update",
        currentModeId: "confirm",
      })),
    ).resolves.toBe("axiom-model");
    expect(request).toHaveBeenCalledExactlyOnceWith("session/set_mode", {
      sessionId: "axiom",
      modeId: "confirm",
    });
    await expect(launch.applySelection("axiom", axiomSetup, undefined, request)).rejects.toThrow(
      "did not confirm its approval mode",
    );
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
