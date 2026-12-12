// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { ModelSelection, ProviderSessionStartInput } from "@cafecode/contracts";

export type ClubAcpDriver = "gemini" | "grok" | "axiom";
export const CLUB_ACP_DEFAULT_MODEL = "native-default";

export type ClubAcpRequest = (method: string, params: object) => Promise<unknown>;

export interface ClubAcpLaunch {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly clientCapabilities?: Record<string, unknown>;
  readonly prepareSession?: (
    initialized: unknown,
    request: ClubAcpRequest,
  ) => Promise<{ readonly accountScope?: string } | void>;
  readonly startupStderrIssue?: (boundedStderr: string) => string | undefined;
  readonly validatePrompt: (text: string) => void;
  readonly validateSessionUpdate?: (update: unknown) => void;
  readonly applySelection: (
    sessionId: string,
    setup: unknown,
    selection: Pick<ModelSelection, "model" | "options"> | undefined,
    request: ClubAcpRequest,
  ) => Promise<string | undefined>;
}

export class ClubAcpProfileError extends Error {
  override readonly name = "ClubAcpProfileError";
}

const EXECUTABLE_PATH_ISSUE = "Set an absolute path to the installed CLI executable.";
const PERMISSION_CONFIRMATION_ISSUE = "The CLI did not confirm its approval mode.";
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;

function validateExecutablePath(value: string): void {
  if (
    value.length > 8192 ||
    !isAbsolute(value) ||
    CONTROL_CHARACTERS.test(value) ||
    (process.platform === "win32" && !/^[a-z]:[\\/][^:"<>|?*]+\.exe$/iu.test(value))
  ) {
    throw new ClubAcpProfileError(EXECUTABLE_PATH_ISSUE);
  }
}

/** Qualification reads only the configured executable. The CLI does not run here. */
export async function resolveClubAcpExecutable(binaryPath: string): Promise<string> {
  validateExecutablePath(binaryPath);
  try {
    const canonical = await realpath(binaryPath);
    validateExecutablePath(canonical);
    if (!(await stat(canonical)).isFile()) throw new ClubAcpProfileError(EXECUTABLE_PATH_ISSUE);
    if (process.platform !== "win32") await access(canonical, constants.X_OK);
    return canonical;
  } catch {
    throw new ClubAcpProfileError(EXECUTABLE_PATH_ISSUE);
  }
}

// Native CLI credentials stay in the user's profile. Inheriting unrelated application
// settings can pass backend secrets, other provider API keys, or runtime injection variables.
const HOST_ENVIRONMENT = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "COMMONPROGRAMFILES",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "TMP",
  "TEMP",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

function cliEnvironment(driver: ClubAcpDriver, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set(HOST_ENVIRONMENT);
  if (driver === "grok") allowed.add("GROK_HOME");
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (value !== undefined && allowed.has(name)) environment[name] = value;
  }
  if (driver === "gemini") environment.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return environment;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    value === value.trim() &&
    !CONTROL_CHARACTERS.test(value)
    ? value
    : undefined;
}

function displayText(value: unknown): string | undefined {
  return typeof value === "string" ? identifier(value.trim()) : undefined;
}

function boundedRecords(value: unknown, max: number): ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(value) && value.length <= max
    ? value.flatMap((entry): ReadonlyArray<Record<string, unknown>> => {
        const item = record(entry);
        return item ? [item] : [];
      })
    : [];
}

interface Selector {
  readonly id: string;
  readonly current: string | undefined;
  readonly choices: ReadonlySet<string>;
}

const MAX_CHOICES = 256;
const NO_CHOICES: ReadonlySet<string> = new Set();

function decodeChoices(raw: unknown, idProperty: "value" | "modelId"): ReadonlySet<string> {
  const choices = new Set<string>();
  let count = 0;
  for (const entry of boundedRecords(raw, MAX_CHOICES)) {
    const group = idProperty === "value" && typeof entry.group === "string";
    if (group && (!Array.isArray(entry.options) || entry.options.length > MAX_CHOICES)) {
      return NO_CHOICES;
    }
    const items = group ? boundedRecords(entry.options, MAX_CHOICES) : [entry];
    for (const item of items) {
      if (++count > MAX_CHOICES) return NO_CHOICES;
      const id = identifier(item[idProperty]);
      if (id === undefined) continue;
      if (choices.has(id)) return NO_CHOICES;
      choices.add(id);
    }
  }
  return choices;
}

function currentChoice(choices: ReadonlySet<string>, current: unknown): string | undefined {
  return typeof current === "string" && choices.has(current) ? current : undefined;
}

function configSelector(
  setup: unknown,
  category: string,
  fallbackId?: string,
): Selector | undefined {
  const options = boundedRecords(record(setup)?.configOptions, 128);
  const candidates = options.filter(
    (option) =>
      option.category === category ||
      (option.category == null && option.id === fallbackId && fallbackId !== undefined),
  );
  const candidate = candidates[0];
  if (candidates.length !== 1 || candidate?.type !== "select") return undefined;
  const id = identifier(candidate.id);
  if (
    !id ||
    options.filter((option) => typeof option.id === "string" && option.id.trim() === id).length !==
      1
  ) {
    return undefined;
  }
  const choices = decodeChoices(candidate.options, "value");
  return {
    id,
    current: currentChoice(choices, candidate.currentValue),
    choices,
  };
}

function modelState(driver: ClubAcpDriver, setup: unknown) {
  if (driver !== "grok") {
    const model = configSelector(setup, "model", "model");
    return { selector: model?.id, current: model?.current, choices: model?.choices ?? NO_CHOICES };
  }
  const models = record(record(setup)?.models);
  const choices = decodeChoices(models?.availableModels, "modelId");
  return {
    selector: undefined,
    current: currentChoice(choices, models?.currentModelId),
    choices,
  };
}

const effortIds = {
  gemini: { option: "reasoningEffort", native: "thinking_level" },
  grok: { option: "reasoningEffort", native: "reasoning_effort" },
  axiom: { option: "thinkingLevel", native: "thinking" },
} as const;

function requireGeminiApproval(setup: unknown, configId?: string): void {
  const mode = configSelector(setup, "mode");
  if (mode?.current !== "default" || (configId !== undefined && configId !== mode.id)) {
    throw new ClubAcpProfileError(PERMISSION_CONFIRMATION_ISSUE);
  }
}

async function applySelection(
  driver: ClubAcpDriver,
  sessionId: string,
  setup: unknown,
  selection: Pick<ModelSelection, "model" | "options"> | undefined,
  request: ClubAcpRequest,
): Promise<string | undefined> {
  const options = selection?.options ?? [];
  const effortRequest = options[0];
  if (
    options.length > 1 ||
    (effortRequest &&
      (effortRequest.id !== effortIds[driver].option || typeof effortRequest.value !== "string"))
  ) {
    throw new ClubAcpProfileError("The CLI does not support the selected model option.");
  }

  const setConfig = (configId: string, value: string) =>
    request("session/set_config_option", { sessionId, configId, value });
  let config = setup;
  let geminiModeId: string | undefined;
  if (driver === "gemini") {
    const mode = configSelector(config, "mode");
    if (!mode?.choices.has("default")) {
      throw new ClubAcpProfileError(PERMISSION_CONFIRMATION_ISSUE);
    }
    geminiModeId = mode.id;
    if (mode.current !== "default") config = await setConfig(mode.id, "default");
    requireGeminiApproval(config, mode.id);
  } else if (driver === "axiom") {
    const modes = record(record(config)?.modes);
    const confirmModes = boundedRecords(modes?.availableModes, 32).filter(
      ({ id }) => id === "confirm",
    );
    if (confirmModes.length !== 1) throw new ClubAcpProfileError(PERMISSION_CONFIRMATION_ISSUE);
    if (modes?.currentModeId !== "confirm") {
      const acknowledged = await request("session/set_mode", { sessionId, modeId: "confirm" });
      if (!record(acknowledged)) throw new ClubAcpProfileError(PERMISSION_CONFIRMATION_ISSUE);
    }
  }

  const initial = modelState(driver, config);
  const desired = selection?.model === CLUB_ACP_DEFAULT_MODEL ? undefined : selection?.model;
  if (desired !== undefined && !initial.choices.has(desired)) {
    throw new ClubAcpProfileError("The CLI did not offer the selected model.");
  }
  const model = desired ?? initial.current;
  if (model !== undefined && model !== initial.current) {
    if (driver === "grok") {
      // Grok's legacy setter acknowledges with an empty object.
      const acknowledged = await request("session/set_model", { sessionId, modelId: model });
      const response = record(acknowledged);
      const reportedModel = record(response?.models)?.currentModelId;
      if (!response || (reportedModel !== undefined && reportedModel !== model)) {
        throw new ClubAcpProfileError("Grok Build did not confirm the selected model.");
      }
      // The previous model's effort selector does not apply to the new model.
      config = acknowledged;
    } else if (initial.selector !== undefined) {
      config = await setConfig(initial.selector, model);
      if (modelState(driver, config).current !== model) {
        throw new ClubAcpProfileError("The CLI did not confirm the selected model.");
      }
    }
  }

  if (effortRequest && typeof effortRequest.value === "string") {
    const value = effortRequest.value;
    const effort = configSelector(config, "thought_level", effortIds[driver].native);
    if (!effort?.choices.has(value)) {
      throw new ClubAcpProfileError(
        "The CLI did not offer the selected thinking level for this model.",
      );
    }
    if (value !== effort.current) {
      config = await setConfig(effort.id, value);
      const confirmed = configSelector(config, "thought_level", effortIds[driver].native);
      if (
        confirmed?.id !== effort.id ||
        confirmed.current !== value ||
        (driver !== "grok" && modelState(driver, config).current !== model)
      ) {
        throw new ClubAcpProfileError("The CLI did not confirm the selected thinking level.");
      }
    }
  }
  if (driver === "gemini") requireGeminiApproval(config, geminiModeId);
  return model;
}

// Wire fingerprints and selectors are drawn from Cafe 78144896's *AcpSupport files.
// Axiom's CLI profile uses the native approval mode, without the desktop Agent API.
const AXIOM_CLIENT_CAPABILITIES = {
  _meta: { axiom: { protocolVersion: "0.2", features: { account: 2, commandInvocation: 1 } } },
};

async function prepareGemini(initialized: unknown): Promise<void> {
  const agent = record(record(initialized)?.agentInfo);
  const name = displayText(agent?.name)?.toLowerCase();
  const title = displayText(agent?.title)?.toLowerCase();
  if (
    name !== "antigravity-acp" &&
    name !== "antigravity acp server" &&
    title !== "antigravity acp server"
  ) {
    throw new ClubAcpProfileError("Select the standalone Antigravity CLI executable for Gemini.");
  }
}

async function prepareGrok(initialized: unknown, request: ClubAcpRequest): Promise<void> {
  const methods = boundedRecords(record(initialized)?.authMethods, 32);
  const cached = methods.filter((method) => method.id === "cached_token");
  const method = cached[0];
  if (cached.length !== 1 || !method || (method.type != null && method.type !== "agent")) {
    throw new ClubAcpProfileError(
      "Sign in to Grok Build in a terminal and use a CLI that supports cached sign-in.",
    );
  }
  await request("authenticate", { methodId: "cached_token" });
}

async function prepareAxiom(
  initialized: unknown,
  request: ClubAcpRequest,
): Promise<{ accountScope: string }> {
  const agent = record(record(initialized)?.agentCapabilities);
  const extension = record(record(agent?._meta)?.axiom);
  const features = record(extension?.features);
  if (
    extension?.protocolVersion !== "0.2" ||
    features?.account !== 2 ||
    features.commandInvocation !== 1
  ) {
    throw new ClubAcpProfileError(
      "Update AxiomCLI to a version that supports the required account and command protocol.",
    );
  }
  const status = record(record(await request("_axiom/account/status", {}))?.status);
  const accountId = identifier(record(status?.account)?.id);
  if (status?.state !== "valid" || accountId === undefined) {
    throw new ClubAcpProfileError("Sign in to AxiomCLI before starting a chat.");
  }
  return { accountScope: createHash("sha256").update(accountId).digest("hex") };
}

function validatePrompt(text: string): void {
  if (text.trimStart().startsWith("/")) {
    throw new ClubAcpProfileError(
      "Run CLI commands in the provider terminal. Enter a chat message here.",
    );
  }
}

type LaunchSettings = Pick<
  ProviderSessionStartInput,
  "runtimeMode" | "interactionMode" | "approvalPolicy" | "sandboxMode" | "additionalDirectories"
> & { readonly binaryPath: string; readonly environment?: NodeJS.ProcessEnv };

export async function resolveClubAcpLaunch(
  driver: ClubAcpDriver,
  settings: LaunchSettings,
): Promise<ClubAcpLaunch> {
  if (
    settings.runtimeMode !== "approval-required" ||
    (settings.interactionMode ?? "default") !== "default"
  ) {
    throw new ClubAcpProfileError("Select Supervised chat for this provider.");
  }
  if (
    (settings.approvalPolicy !== undefined && settings.approvalPolicy !== "on-request") ||
    (settings.sandboxMode !== undefined &&
      (driver !== "grok" || settings.sandboxMode !== "read-only")) ||
    (settings.additionalDirectories?.length ?? 0) > 0
  ) {
    throw new ClubAcpProfileError(
      "Use this provider's default approval settings and one project directory.",
    );
  }
  const executable = await resolveClubAcpExecutable(settings.binaryPath);
  const common = {
    executable,
    environment: cliEnvironment(driver, settings.environment ?? process.env),
    validatePrompt,
    applySelection: (sessionId, setup, selection, request) =>
      applySelection(driver, sessionId, setup, selection, request),
  } satisfies Omit<ClubAcpLaunch, "args">;
  switch (driver) {
    case "gemini":
      return {
        ...common,
        args: ["acp"],
        prepareSession: prepareGemini,
        validateSessionUpdate: (update) => {
          if (record(update)?.sessionUpdate === "config_option_update")
            requireGeminiApproval(update);
        },
      };
    case "grok":
      return {
        ...common,
        args: [
          "--no-auto-update",
          "--sandbox",
          "read-only",
          "--permission-mode",
          "default",
          "agent",
          "--no-leader",
          "stdio",
        ],
        prepareSession: prepareGrok,
        startupStderrIssue: (stderr) =>
          stderr.toLowerCase().includes("warning: sandbox could not be applied:")
            ? "Grok Build could not start its read-only sandbox. Check the CLI sandbox requirements."
            : undefined,
      };
    case "axiom":
      return {
        ...common,
        args: [
          "acp",
          "--frontend",
          "cli",
          ...(process.platform === "darwin" ? ["--no-keychain-ui"] : []),
        ],
        clientCapabilities: AXIOM_CLIENT_CAPABILITIES,
        prepareSession: prepareAxiom,
        validateSessionUpdate: (update) => {
          const event = record(update);
          if (event?.sessionUpdate === "current_mode_update" && event.currentModeId !== "confirm") {
            throw new ClubAcpProfileError(PERMISSION_CONFIRMATION_ISSUE);
          }
        },
      };
  }
}
