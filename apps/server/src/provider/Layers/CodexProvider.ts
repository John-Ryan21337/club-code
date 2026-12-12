import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Types from "effect/Types";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexSchema from "effect-codex-app-server/schema";
import * as CodexErrors from "effect-codex-app-server/errors";

import type {
  CodexSettings,
  ServerProvider,
  ServerProviderState,
  ModelCapabilities,
  ServerProviderModel,
  ServerProviderSkill,
  ServerProviderAccountRateLimits,
  ServerProviderAccountRateLimitSnapshot,
  ServerProviderAccountRateLimitWindow,
  ServerProviderAccountRateLimitResetCredit,
  ServerProviderPaidUsage,
} from "@cafecode/contracts";
import {
  normalizeLmStudioBaseUrl,
  ProviderDriverKind,
  ServerSettingsError,
} from "@cafecode/contracts";

import { createModelCapabilities } from "@cafecode/shared/model";
import { compareSemverVersions, parseSemver } from "@cafecode/shared/semver";
import {
  AUTH_PROBE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  buildServerProvider,
  detailFromResult,
  isCommandMissingCause,
  parseGenericCliVersion,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import { CODEX_LMSTUDIO_ROOT_ARGS } from "../codexLmStudioLaunch.ts";
import packageJson from "../../../package.json" with { type: "json" };
const isCodexAppServerSpawnError = Schema.is(CodexErrors.CodexAppServerSpawnError);

const CODEX_PRESENTATION = {
  displayName: "Codex",
  showInteractionModeToggle: true,
} as const;

const MAX_PROVIDER_EMAIL_LENGTH = 320;
const CODEX_ACCOUNT_RATE_LIMIT_TIMEOUT = Duration.seconds(10);
const CODEX_ACCOUNT_RATE_LIMIT_TIMEOUT_MS = 3_000;
const CODEX_CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_ORIGINATOR = "cafecode_desktop";
export const CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE =
  "Codex CLI login status check timed out. Provider sessions may still work.";
/**
 * A disposable health probe gets one graceful interval to exit before the
 * scope finalizer's SIGKILL backstop runs.
 */
const CODEX_HEALTH_PROBE_TERMINATION_GRACE = Duration.seconds(1);
const LM_STUDIO_DISCOVERY_TIMEOUT_MS = 3_000;
const MAX_LM_STUDIO_MODEL_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LM_STUDIO_DISCOVERED_MODELS = 256;
const MAX_LM_STUDIO_MODEL_ID_LENGTH = 256;

const LmStudioOpenAiModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
    }),
  ),
});

const LmStudioNativeModelList = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(["llm", "embedding"]),
      key: Schema.String,
      display_name: Schema.String,
      loaded_instances: Schema.Array(
        Schema.Struct({
          id: Schema.String,
        }),
      ),
    }),
  ),
});
const decodeLmStudioOpenAiModelList = Schema.decodeUnknownSync(LmStudioOpenAiModelList);
const decodeLmStudioNativeModelList = Schema.decodeUnknownSync(LmStudioNativeModelList);

export type LmStudioModelDiscovery =
  | {
      readonly status: "ready";
      readonly models: ReadonlyArray<ServerProviderModel>;
      readonly message: string;
    }
  | {
      readonly status: "empty" | "offline" | "authentication-required" | "invalid-response";
      readonly models: readonly [];
      readonly message: string;
    };

type LmStudioHttpJsonResult =
  | { readonly status: "ok"; readonly payload: unknown }
  | { readonly status: "http-error"; readonly statusCode: number }
  | { readonly status: "invalid-response" }
  | { readonly status: "offline" };

export interface CodexAppServerProviderSnapshot {
  readonly account: CodexSchema.V2GetAccountResponse;
  readonly accountRateLimits?: ServerProviderAccountRateLimits;
  readonly version: string | undefined;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

function reasoningEffortLabel(reasoningEffort: string): string {
  // Codex rust-v0.143.0 keeps reasoning effort as a non-empty
  // open string advertised by the model. Keep known friendly labels, but never
  // reject or render an undefined label for a newly introduced upstream effort.
  const label = Object.hasOwn(REASONING_EFFORT_LABELS, reasoningEffort)
    ? REASONING_EFFORT_LABELS[reasoningEffort]
    : undefined;
  return label ?? reasoningEffort;
}

function codexAccountAuthLabel(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account) return undefined;
  if (account.type === "apiKey") return "OpenAI API Key";
  if (account.type === "amazonBedrock") return "Amazon Bedrock";
  if (account.type === "gcp") return "Google Cloud Vertex AI";
  if (account.type !== "chatgpt") return undefined;

  switch (account.planType) {
    case "free":
      return "ChatGPT Free Subscription";
    case "go":
      return "ChatGPT Go Subscription";
    case "plus":
      return "ChatGPT Plus Subscription";
    case "pro":
      return "ChatGPT Pro 20x Subscription";
    case "prolite":
      return "ChatGPT Pro 5x Subscription";
    case "promax":
      // Codex 0.163 labels this plan "Pro (Max)" (protocol/src/auth.rs).
      return "ChatGPT Pro Max Subscription";
    case "team":
      return "ChatGPT Team Subscription";
    case "self_serve_business_prolite":
    case "self_serve_business_usage_based":
    case "business":
      return "ChatGPT Business Subscription";
    case "ent26":
    case "hc_consumption":
    case "law":
    case "finserv":
    case "enterprise_cbp_automation":
    case "enterprise_cbp_usage_based":
    case "enterprise":
      return "ChatGPT Enterprise Subscription";
    case "edu":
    case "edu_plus":
    case "edu_pro":
      return "ChatGPT Edu Subscription";
    case "sci":
      return "Academic Researchers";
    case "sci_plus":
      return "Academic Researchers Plus";
    case "unknown":
      return "ChatGPT Subscription";
    default:
      account.planType satisfies never;
      return undefined;
  }
}

function codexAccountEmail(account: CodexSchema.V2GetAccountResponse["account"]) {
  if (!account || account.type !== "chatgpt") return undefined;
  return account.email;
}

function normalizeProviderEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PROVIDER_EMAIL_LENGTH ||
    !trimmed.includes("@") ||
    hasUnsafeEmailCharacter(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function hasUnsafeEmailCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (char.trim().length === 0 || code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function readEmailField(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  return normalizeProviderEmail((value as Record<string, unknown>).email);
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  const payload = parts[1];
  if (!payload) return undefined;

  try {
    // This payload is only a local metadata source after `codex login status`
    // says Codex is authenticated. Cafe never treats this unsigned decode as an
    // auth proof, and `normalizeProviderEmail` bounds and sanitizes the only
    // field that crosses into the redacted settings UI.
    const base64 = payload.replaceAll("-", "+").replaceAll("_", "/");
    const padded = `${base64}${"=".repeat((4 - (base64.length % 4)) % 4)}`;
    const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as unknown;
    return decoded && typeof decoded === "object" && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractCodexAuthEmail(authJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(authJson) as unknown;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;

  const record = parsed as Record<string, unknown>;
  const directEmail = readEmailField(record) ?? readEmailField(record.account);
  if (directEmail) return directEmail;

  const tokens = record.tokens;
  if (!tokens || typeof tokens !== "object") return undefined;
  const idToken = (tokens as Record<string, unknown>).id_token;
  if (typeof idToken !== "string" || idToken.length === 0) return undefined;
  return readEmailField(decodeJwtPayload(idToken));
}

function resolveCodexAuthFilePath(input: {
  readonly path: Path.Path;
  readonly codexSettings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
}): string | undefined {
  const configuredHome = input.codexSettings.homePath.trim();
  const homePath =
    configuredHome.length > 0
      ? expandHomePath(configuredHome)
      : input.environment.CODEX_HOME?.trim()
        ? expandHomePath(input.environment.CODEX_HOME)
        : input.environment.HOME?.trim()
          ? input.path.join(input.environment.HOME, ".codex")
          : undefined;
  return homePath ? input.path.join(input.path.resolve(homePath), "auth.json") : undefined;
}

const readCodexAuthEmail = Effect.fn("readCodexAuthEmail")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const authPath = resolveCodexAuthFilePath({ path, codexSettings, environment });
  if (!authPath) return undefined;

  const isSymlink = yield* fileSystem.readLink(authPath).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (isSymlink) {
    return undefined;
  }

  const authJson = yield* fileSystem.readFileString(authPath).pipe(Effect.option);
  return Option.isSome(authJson) ? extractCodexAuthEmail(authJson.value) : undefined;
});

/** Private cache key for the effective credentials. Never store or report it outside this process. */
export const readCodexAuthRevision = Effect.fn("readCodexAuthRevision")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const authPath = resolveCodexAuthFilePath({ path, codexSettings, environment });
  if (!authPath) return undefined;
  return yield* Effect.gen(function* () {
    const limit = 256 * 1024;
    const info = yield* fileSystem.stat(authPath);
    if (info.type !== "File" || info.size > BigInt(limit)) return undefined;
    const file = yield* fileSystem.open(authPath, { flag: "r" });
    const bytes = yield* file.readAlloc(limit + 1);
    return Option.isSome(bytes) && BigInt(bytes.value.length) === info.size
      ? createHash("sha256").update(bytes.value).digest("hex")
      : undefined;
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  );
});

interface CodexUsageCredentials {
  readonly accessToken: string;
  readonly accountId?: string;
  readonly isFedrampAccount: boolean;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readSafeHeaderValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 16_384) return undefined;
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) {
      return undefined;
    }
  }
  return trimmed;
}

function readTrimmedMetadata(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readPositiveInteger(value: unknown): number | undefined {
  const numeric = readFiniteNumber(value);
  return numeric !== undefined && Number.isInteger(numeric) && numeric > 0 ? numeric : undefined;
}

function readNonNegativeInteger(value: unknown): number | undefined {
  const numeric = readFiniteNumber(value);
  return numeric !== undefined && Number.isInteger(numeric) && numeric >= 0 ? numeric : undefined;
}

function windowMinutesFromSeconds(seconds: number | undefined): number | undefined {
  if (seconds === undefined || seconds <= 0) return undefined;
  return Math.ceil(seconds / 60);
}

function readChatGptAuthClaims(idToken: unknown): Record<string, unknown> | undefined {
  if (typeof idToken !== "string" || idToken.length === 0) return undefined;
  return readRecord(decodeJwtPayload(idToken)?.["https://api.openai.com/auth"]);
}

function extractCodexUsageCredentials(authJson: string): CodexUsageCredentials | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(authJson) as unknown;
  } catch {
    return undefined;
  }

  const record = readRecord(parsed);
  if (!record || record.auth_mode !== "chatgpt") return undefined;

  const tokens = readRecord(record.tokens);
  const accessToken = readSafeHeaderValue(tokens?.access_token);
  if (!tokens || !accessToken) return undefined;

  const authClaims = readChatGptAuthClaims(tokens.id_token);
  const accountId =
    readSafeHeaderValue(tokens.account_id) ?? readSafeHeaderValue(authClaims?.chatgpt_account_id);
  const isFedrampAccount = authClaims?.chatgpt_account_is_fedramp === true;
  return {
    accessToken,
    ...(accountId ? { accountId } : {}),
    isFedrampAccount,
  };
}

const readCodexUsageCredentials = Effect.fn("readCodexUsageCredentials")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<CodexUsageCredentials | undefined, never, FileSystem.FileSystem | Path.Path> {
  // Provider snapshots normally receive the effective shadow CODEX_HOME from
  // `CodexDriver`; avoid reading a user's default ~/.codex during isolated
  // status tests or low-level helper calls that have not opted into a home.
  if (codexSettings.homePath.trim().length === 0 && !environment.CODEX_HOME?.trim()) {
    return undefined;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const authPath = resolveCodexAuthFilePath({ path, codexSettings, environment });
  if (!authPath) return undefined;

  const isSymlink = yield* fileSystem.readLink(authPath).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (isSymlink) {
    return undefined;
  }

  const authJson = yield* fileSystem.readFileString(authPath).pipe(Effect.option);
  return Option.isSome(authJson) ? extractCodexUsageCredentials(authJson.value) : undefined;
});

function mapGeneratedRateLimitWindow(
  window: CodexSchema.V2GetAccountRateLimitsResponse__RateLimitWindow | null | undefined,
): ServerProviderAccountRateLimitWindow | null {
  if (!window) return null;
  return {
    usedPercent: window.usedPercent,
    ...(window.windowDurationMins !== undefined
      ? { windowDurationMins: window.windowDurationMins }
      : {}),
    ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
  };
}

function mapGeneratedCredits(
  credits: CodexSchema.V2GetAccountRateLimitsResponse__CreditsSnapshot | null,
): Exclude<ServerProviderAccountRateLimitSnapshot["credits"], undefined> {
  if (credits === null) return null;
  return {
    hasCredits: credits.hasCredits,
    unlimited: credits.unlimited,
    ...(credits.balance !== undefined ? { balance: credits.balance } : {}),
  };
}

function mapGeneratedSpendControlLimit(
  limit: CodexSchema.V2GetAccountRateLimitsResponse__SpendControlLimitSnapshot | null | undefined,
): Exclude<ServerProviderAccountRateLimitSnapshot["individualLimit"], undefined> {
  if (limit === null || limit === undefined) return null;
  return {
    limit: limit.limit,
    remainingPercent: limit.remainingPercent,
    resetsAt: limit.resetsAt,
    used: limit.used,
  };
}

function mapGeneratedRateLimitSnapshot(
  snapshot: CodexSchema.V2GetAccountRateLimitsResponse__RateLimitSnapshot,
): ServerProviderAccountRateLimitSnapshot {
  return {
    ...(snapshot.limitId !== undefined ? { limitId: snapshot.limitId } : {}),
    ...(snapshot.limitName !== undefined ? { limitName: snapshot.limitName } : {}),
    ...(snapshot.planType !== undefined ? { planType: snapshot.planType } : {}),
    ...(snapshot.rateLimitReachedType !== undefined
      ? { rateLimitReachedType: snapshot.rateLimitReachedType }
      : {}),
    ...(snapshot.spendControlReached !== undefined
      ? { spendControlReached: snapshot.spendControlReached }
      : {}),
    ...(snapshot.individualLimit !== undefined
      ? { individualLimit: mapGeneratedSpendControlLimit(snapshot.individualLimit) }
      : {}),
    ...(snapshot.primary !== undefined
      ? { primary: mapGeneratedRateLimitWindow(snapshot.primary) }
      : {}),
    ...(snapshot.secondary !== undefined
      ? { secondary: mapGeneratedRateLimitWindow(snapshot.secondary) }
      : {}),
    ...(snapshot.credits !== undefined ? { credits: mapGeneratedCredits(snapshot.credits) } : {}),
  };
}

function mapCodexPaidUsage(
  snapshot: ServerProviderAccountRateLimitSnapshot,
  checkedAt: string,
): ServerProviderPaidUsage | undefined {
  const credits = snapshot.credits;
  const spendLimit = snapshot.individualLimit;
  if ((!credits || credits === null) && (!spendLimit || spendLimit === null)) {
    return undefined;
  }

  const remainingPercent =
    spendLimit &&
    Number.isFinite(spendLimit.remainingPercent) &&
    spendLimit.remainingPercent >= 0 &&
    spendLimit.remainingPercent <= 100
      ? spendLimit.remainingPercent
      : undefined;
  const status =
    spendLimit || credits?.hasCredits === true
      ? ("enabled" as const)
      : credits?.unlimited === true
        ? ("unlimited" as const)
        : ("disabled" as const);

  return {
    status,
    checkedAt,
    ...(credits?.balance ? { balance: credits.balance } : {}),
    ...(spendLimit ? { used: spendLimit.used, limit: spendLimit.limit } : {}),
    ...(remainingPercent !== undefined
      ? {
          remainingPercent,
          utilizationPercent: 100 - remainingPercent,
        }
      : {}),
    ...(spendLimit ? { resetsAt: spendLimit.resetsAt } : {}),
  };
}

function mapGeneratedRateLimitResetCredits(
  summary:
    | CodexSchema.V2GetAccountRateLimitsResponse__RateLimitResetCreditsSummary
    | null
    | undefined,
): ServerProviderAccountRateLimits["rateLimitResetCredits"] | undefined {
  if (summary === undefined) return undefined;
  if (summary === null) return null;
  return {
    availableCount: summary.availableCount,
    ...(summary.credits !== undefined
      ? {
          credits:
            summary.credits === null ? null : summary.credits.map(mapGeneratedRateLimitResetCredit),
        }
      : {}),
  };
}

function mapGeneratedRateLimitResetCredit(
  credit: CodexSchema.V2GetAccountRateLimitsResponse__RateLimitResetCredit,
): ServerProviderAccountRateLimitResetCredit {
  return {
    id: credit.id,
    resetType: credit.resetType,
    status: credit.status,
    grantedAt: credit.grantedAt,
    ...(credit.expiresAt !== undefined ? { expiresAt: credit.expiresAt } : {}),
    ...(credit.title !== undefined ? { title: credit.title } : {}),
    ...(credit.description !== undefined ? { description: credit.description } : {}),
  };
}

function codexAppServerRateLimitsToServer(
  response: CodexSchema.V2GetAccountRateLimitsResponse,
  checkedAt: string,
): ServerProviderAccountRateLimits {
  const byLimitId =
    response.rateLimitsByLimitId === null || response.rateLimitsByLimitId === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(response.rateLimitsByLimitId).map(([limitId, snapshot]) => [
            limitId,
            mapGeneratedRateLimitSnapshot(snapshot),
          ]),
        );
  const rateLimitResetCredits = mapGeneratedRateLimitResetCredits(response.rateLimitResetCredits);
  const rateLimits = mapGeneratedRateLimitSnapshot(response.rateLimits);
  const paidUsage = mapCodexPaidUsage(rateLimits, checkedAt);

  return {
    rateLimits,
    ...(byLimitId ? { rateLimitsByLimitId: byLimitId } : {}),
    ...(rateLimitResetCredits !== undefined ? { rateLimitResetCredits } : {}),
    ...(paidUsage ? { paidUsage } : {}),
    checkedAt,
  };
}

function mapRawRateLimitWindow(value: unknown): ServerProviderAccountRateLimitWindow | null {
  const record = readRecord(value);
  if (!record) return null;

  const usedPercent = readFiniteNumber(record.used_percent ?? record.usedPercent);
  if (usedPercent === undefined) return null;

  const resetAt = readPositiveInteger(record.reset_at ?? record.resetsAt);
  const windowSeconds = readPositiveInteger(
    record.limit_window_seconds ?? record.limitWindowSeconds,
  );
  const windowDurationMins =
    readPositiveInteger(record.window_duration_mins ?? record.windowDurationMins) ??
    windowMinutesFromSeconds(windowSeconds);

  return {
    usedPercent,
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(resetAt !== undefined ? { resetsAt: resetAt } : {}),
  };
}

function mapRawCredits(value: unknown): ServerProviderAccountRateLimitSnapshot["credits"] {
  const record = readRecord(value);
  if (!record) return undefined;
  const hasCredits = record.has_credits ?? record.hasCredits;
  const unlimited = record.unlimited;
  if (typeof hasCredits !== "boolean" || typeof unlimited !== "boolean") {
    return undefined;
  }
  const balance = readTrimmedMetadata(record.balance);
  return {
    hasCredits,
    unlimited,
    ...(balance ? { balance } : {}),
  };
}

function mapRawSpendControlLimit(
  value: unknown,
): ServerProviderAccountRateLimitSnapshot["individualLimit"] {
  if (value === null) return null;
  const record = readRecord(value);
  if (!record) return undefined;
  const limit = readTrimmedMetadata(record.limit);
  const remainingPercent = readFiniteNumber(record.remaining_percent ?? record.remainingPercent);
  const resetsAt = readNonNegativeInteger(record.resets_at ?? record.resetsAt);
  const used = readTrimmedMetadata(record.used);
  if (!limit || remainingPercent === undefined || resetsAt === undefined || !used) {
    return undefined;
  }
  return { limit, remainingPercent, resetsAt, used };
}

function mapRawRateLimitReachedType(value: unknown): string | undefined {
  const direct = readTrimmedMetadata(value);
  if (direct) return direct;
  const record = readRecord(value);
  return readTrimmedMetadata(record?.kind ?? record?.type);
}

function mapRawRateLimitResetCredits(
  value: unknown,
): ServerProviderAccountRateLimits["rateLimitResetCredits"] | undefined {
  if (value === null) return null;
  const record = readRecord(value);
  if (!record) return undefined;
  const availableCount = readNonNegativeInteger(record.available_count ?? record.availableCount);
  if (availableCount === undefined) return undefined;
  const rawCredits = record.credits;
  return {
    availableCount,
    ...(rawCredits === null
      ? { credits: null }
      : Array.isArray(rawCredits)
        ? {
            credits: rawCredits.map(mapRawRateLimitResetCredit).filter(isRateLimitResetCredit),
          }
        : {}),
  };
}

function isRateLimitResetCredit(
  value: ServerProviderAccountRateLimitResetCredit | null,
): value is ServerProviderAccountRateLimitResetCredit {
  return value !== null;
}

function mapRawRateLimitResetCredit(
  value: unknown,
): ServerProviderAccountRateLimitResetCredit | null {
  const record = readRecord(value);
  if (!record) return null;
  const id = readTrimmedMetadata(record.id);
  const grantedAt = readNonNegativeInteger(record.granted_at ?? record.grantedAt);
  if (!id || grantedAt === undefined) return null;
  const resetType = readTrimmedMetadata(record.reset_type ?? record.resetType);
  const status = readTrimmedMetadata(record.status);
  const expiresAt = readNonNegativeInteger(record.expires_at ?? record.expiresAt);
  const title = readTrimmedMetadata(record.title);
  const description = readTrimmedMetadata(record.description);
  return {
    id,
    resetType:
      resetType === "codexRateLimits" || resetType === "codex_rate_limits"
        ? "codexRateLimits"
        : "unknown",
    status:
      status === "available" ||
      status === "redeeming" ||
      status === "redeemed" ||
      status === "unknown"
        ? status
        : "unknown",
    grantedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

function mapRawRateLimitSnapshot(input: {
  readonly limitId: string;
  readonly limitName?: string | undefined;
  readonly rateLimit: unknown;
  readonly credits?: unknown;
  readonly planType?: string | undefined;
  readonly rateLimitReachedType?: string | undefined;
  readonly spendControlReached?: unknown;
  readonly individualLimit?: unknown;
}): ServerProviderAccountRateLimitSnapshot {
  const rateLimit = readRecord(input.rateLimit);
  const primary = mapRawRateLimitWindow(rateLimit?.primary_window ?? rateLimit?.primary);
  const secondary = mapRawRateLimitWindow(rateLimit?.secondary_window ?? rateLimit?.secondary);
  const credits = mapRawCredits(input.credits);
  const rawSpendControlReached =
    input.spendControlReached ?? rateLimit?.spend_control_reached ?? rateLimit?.spendControlReached;
  const spendControlReached =
    typeof rawSpendControlReached === "boolean" ? rawSpendControlReached : undefined;
  const individualLimit = mapRawSpendControlLimit(
    input.individualLimit ?? rateLimit?.individual_limit ?? rateLimit?.individualLimit,
  );

  return {
    limitId: input.limitId,
    ...(input.limitName ? { limitName: input.limitName } : {}),
    ...(input.planType ? { planType: input.planType } : {}),
    ...(input.rateLimitReachedType ? { rateLimitReachedType: input.rateLimitReachedType } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(individualLimit !== undefined ? { individualLimit } : {}),
    ...(primary ? { primary } : {}),
    ...(secondary ? { secondary } : {}),
    ...(credits ? { credits } : {}),
  };
}

function parseCodexAccountRateLimitsPayload(
  payload: unknown,
  checkedAt: string,
): ServerProviderAccountRateLimits | undefined {
  const record = readRecord(payload);
  if (!record) return undefined;

  const planType = readTrimmedMetadata(record.plan_type ?? record.planType);
  const rateLimitReachedType = mapRawRateLimitReachedType(
    record.rate_limit_reached_type ?? record.rateLimitReachedType,
  );
  const rateLimitResetCredits = mapRawRateLimitResetCredits(
    record.rate_limit_reset_credits ?? record.rateLimitResetCredits,
  );
  const primarySnapshot = mapRawRateLimitSnapshot({
    limitId: "codex",
    rateLimit: record.rate_limit ?? record.rateLimit,
    credits: record.credits,
    spendControlReached: record.spend_control_reached ?? record.spendControlReached,
    individualLimit: record.individual_limit ?? record.individualLimit,
    ...(planType ? { planType } : {}),
    ...(rateLimitReachedType ? { rateLimitReachedType } : {}),
  });
  const rateLimitsByLimitId: Record<string, ServerProviderAccountRateLimitSnapshot> = {
    codex: primarySnapshot,
  };

  const additionalRateLimits = record.additional_rate_limits ?? record.additionalRateLimits;
  if (Array.isArray(additionalRateLimits)) {
    for (const entry of additionalRateLimits) {
      const additional = readRecord(entry);
      const limitId = readTrimmedMetadata(
        additional?.metered_feature ?? additional?.meteredFeature,
      );
      if (!additional || !limitId) {
        continue;
      }
      rateLimitsByLimitId[limitId] = mapRawRateLimitSnapshot({
        limitId,
        limitName: readTrimmedMetadata(additional.limit_name ?? additional.limitName),
        rateLimit: additional.rate_limit ?? additional.rateLimit,
        spendControlReached: additional.spend_control_reached ?? additional.spendControlReached,
        individualLimit: additional.individual_limit ?? additional.individualLimit,
        ...(planType ? { planType } : {}),
      });
    }
  }
  const paidUsage = mapCodexPaidUsage(primarySnapshot, checkedAt);

  return {
    rateLimits: rateLimitsByLimitId.codex ?? primarySnapshot,
    rateLimitsByLimitId,
    ...(rateLimitResetCredits !== undefined ? { rateLimitResetCredits } : {}),
    ...(paidUsage ? { paidUsage } : {}),
    checkedAt,
  };
}

/**
 * Read only the redacted ChatGPT account-usage snapshot used by Codex.
 *
 * Codex owns credential-store, account-id, FedRAMP, and backend routing details.
 * Using its versioned app-server request keeps this refresh compatible when
 * those implementation details change. Only the schema-bounded usage summary
 * leaves this module.
 */
export const readCodexAccountRateLimitsViaAppServer = Effect.fn(
  "readCodexAccountRateLimitsViaAppServer",
)(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
  checkedAt: string,
): Effect.fn.Return<
  ServerProviderAccountRateLimits | undefined,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const resolvedHomePath = codexSettings.homePath
    ? expandHomePath(codexSettings.homePath)
    : undefined;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const clientContext = yield* Layer.build(
        CodexClient.layerCommand({
          command: codexSettings.binaryPath,
          args: buildCodexProviderAppServerArgs(),
          cwd: process.cwd(),
          env: {
            ...environment,
            ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
          },
        }),
      );
      const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
        Effect.provide(clientContext),
      );
      yield* client.request("initialize", {
        clientInfo: {
          name: "cafecode_desktop",
          title: "Club Code Desktop",
          version: packageJson.version,
        },
        capabilities: { experimentalApi: true },
      });
      yield* client.notify("initialized", undefined);
      return yield* client.request("account/rateLimits/read", undefined).pipe(
        Effect.map((response) => codexAppServerRateLimitsToServer(response, checkedAt)),
        Effect.timeout(CODEX_ACCOUNT_RATE_LIMIT_TIMEOUT),
      );
    }).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
  );
});

async function fetchCodexAccountRateLimits(input: {
  readonly credentials: CodexUsageCredentials;
  readonly checkedAt: string;
}): Promise<ServerProviderAccountRateLimits | undefined> {
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${input.credentials.accessToken}`,
      originator: CODEX_ORIGINATOR,
      "user-agent": `${CODEX_ORIGINATOR}/${packageJson.version}`,
    };
    if (input.credentials.accountId) headers["ChatGPT-Account-ID"] = input.credentials.accountId;
    if (input.credentials.isFedrampAccount) headers["X-OpenAI-Fedramp"] = "true";
    const response = await fetch(CODEX_CHATGPT_USAGE_URL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CODEX_ACCOUNT_RATE_LIMIT_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    return parseCodexAccountRateLimitsPayload(await response.json(), input.checkedAt);
  } catch {
    return undefined;
  }
}

/** Legacy lightweight status-probe path. Manual and scheduled usage refreshes
 * use the versioned app-server method above; keeping this read here avoids
 * turning every full health probe into a second CLI process. */
export const readCodexAccountRateLimits = Effect.fn("readCodexAccountRateLimits")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv,
  checkedAt: string,
): Effect.fn.Return<
  ServerProviderAccountRateLimits | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const credentials = yield* readCodexUsageCredentials(codexSettings, environment);
  if (!credentials) return undefined;
  return yield* Effect.promise(() => fetchCodexAccountRateLimits({ credentials, checkedAt }));
});

import { codexContextWindowDescriptor } from "../CodexContextWindow.ts";

function mapCodexModelCapabilities(
  model: CodexSchema.V2ModelListResponse__Model,
): ModelCapabilities {
  const reasoningOptions = model.supportedReasoningEfforts.map(({ reasoningEffort }) =>
    reasoningEffort === model.defaultReasoningEffort
      ? {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
          isDefault: true,
        }
      : {
          id: reasoningEffort,
          label: reasoningEffortLabel(reasoningEffort),
        },
  );
  const defaultReasoning = reasoningOptions.find((option) => option.isDefault)?.id;
  const contextDescriptor = codexContextWindowDescriptor(model.model);
  // The explicit service tier catalog takes precedence over the legacy alias.
  // Keep Standard as the Club default even when Codex has a paid catalog default.
  const supportsFastMode = model.serviceTiers
    ? model.serviceTiers.some((tier) => tier.id === "priority" || tier.id === "fast")
    : (model.additionalSpeedTiers ?? []).includes("fast");
  const supportsUltraFast = model.serviceTiers?.some((tier) => tier.id === "ultrafast") === true;
  return createModelCapabilities({
    optionDescriptors: [
      ...(reasoningOptions.length > 0
        ? [
            {
              id: "reasoningEffort",
              label: "Reasoning",
              type: "select" as const,
              options: reasoningOptions,
              ...(defaultReasoning ? { currentValue: defaultReasoning } : {}),
            },
          ]
        : []),
      ...(contextDescriptor ? [contextDescriptor] : []),
      ...(supportsUltraFast
        ? [
            {
              id: "serviceTier",
              label: "Speed",
              type: "select" as const,
              currentValue: "default",
              options: [
                { id: "default", label: "Standard", isDefault: true },
                ...(supportsFastMode ? [{ id: "priority", label: "Fast" }] : []),
                { id: "ultrafast", label: "Ultra Fast" },
              ],
            },
          ]
        : supportsFastMode
          ? [
              {
                id: "fastMode",
                label: "Fast Mode",
                type: "boolean" as const,
              },
            ]
          : []),
    ],
  });
}

const toDisplayName = (model: CodexSchema.V2ModelListResponse__Model): string => {
  // Capitalize 'gpt' to 'GPT-' and capitalize any letter following a dash
  return model.displayName
    .replace(/^gpt/i, "GPT") // Handle start with 'gpt' or 'GPT'
    .replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase());
};

function makeStaticCodexReasoningCapabilities(input: {
  readonly defaultEffort: CodexSchema.V2ModelListResponse__ReasoningEffort;
  readonly supportedEfforts?: ReadonlyArray<CodexSchema.V2ModelListResponse__ReasoningEffort>;
  readonly supportsFastMode?: boolean;
}): ModelCapabilities {
  const supportedEfforts = input.supportedEfforts ?? ["low", "medium", "high", "xhigh"];
  return createModelCapabilities({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: supportedEfforts.map((reasoningEffort) =>
          reasoningEffort === input.defaultEffort
            ? {
                id: reasoningEffort,
                label: reasoningEffortLabel(reasoningEffort),
                isDefault: true,
              }
            : {
                id: reasoningEffort,
                label: reasoningEffortLabel(reasoningEffort),
              },
        ),
        currentValue: input.defaultEffort,
      },
      ...(input.supportsFastMode
        ? [
            {
              id: "fastMode",
              label: "Fast Mode",
              type: "boolean" as const,
            },
          ]
        : []),
    ],
  });
}

const CODEX_STANDARD_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
const CODEX_MAX_REASONING_EFFORTS = [...CODEX_STANDARD_REASONING_EFFORTS, "max"] as const;
// Includes the Codex 0.177.3 default and older fallback entries. The live
// app-server response remains authoritative when available; this fallback keeps
// fresh installs usable before the full Codex probe refreshes provider cache.
const CODEX_ULTRA_REASONING_EFFORTS = [...CODEX_MAX_REASONING_EFFORTS, "ultra"] as const;
const MINIMUM_STATIC_CODEX_MODEL_VERSIONS: Readonly<Record<string, string>> = {
  "gpt-6.3-astra": "0.177.3",
  "gpt-6.2-sol": "0.169.1",
  "gpt-6.2-astra": "0.169.1",
  "gpt-6.1-terra": "0.165.0",
};

// Lightweight provider status deliberately avoids `codex app-server`; keep a
// conservative model fallback so a fresh install still has selectable Codex
// models before the full app-server diagnostic path has ever populated cache.
const ASTRA_CODEX_MODEL: ServerProviderModel = {
  slug: "gpt-6-astra",
  name: "GPT-6-Astra",
  isCustom: false,
  capabilities: makeStaticCodexReasoningCapabilities({
    defaultEffort: "low",
    supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
    supportsFastMode: true,
  }),
};

const KNOWN_CUSTOM_CODEX_MODELS: ReadonlyMap<string, ServerProviderModel> = new Map([
  [ASTRA_CODEX_MODEL.slug, { ...ASTRA_CODEX_MODEL, isCustom: true }],
]);

const STATIC_CODEX_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "gpt-6.3-astra",
    name: "GPT-6.3-Astra",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "low",
      supportedEfforts: [...CODEX_ULTRA_REASONING_EFFORTS, "persistent"],
      supportsFastMode: true,
    }),
  },
  ...["sol", "astra"].map(
    (family): ServerProviderModel => ({
      slug: `gpt-6.2-${family}`,
      name: `GPT-6.2-${family === "sol" ? "Sol" : "Astra"}`,
      isCustom: false,
      capabilities: makeStaticCodexReasoningCapabilities({
        defaultEffort: "low",
        supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
        supportsFastMode: true,
      }),
    }),
  ),
  ASTRA_CODEX_MODEL,
  {
    slug: "gpt-6.1-sol",
    name: "GPT-6.1-Sol",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "low",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "low",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-6-sol",
    name: "GPT-6-Sol",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-6-luna",
    name: "GPT-6-Luna",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_MAX_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.6-sol",
    name: "GPT-5.6-Sol",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "low",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.6-terra",
    name: "GPT-5.6-Terra",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_ULTRA_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.6-luna",
    name: "GPT-5.6-Luna",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_MAX_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.5",
    name: "GPT-5.5",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.4",
    name: "GPT-5.4",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
      supportsFastMode: true,
    }),
  },
  {
    slug: "gpt-5.4-mini",
    name: "GPT-5.4-Mini",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "medium",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
    }),
  },
  {
    slug: "gpt-5.3-codex-spark",
    name: "GPT-5.3-Codex-Spark",
    isCustom: false,
    capabilities: makeStaticCodexReasoningCapabilities({
      defaultEffort: "high",
      supportedEfforts: CODEX_STANDARD_REASONING_EFFORTS,
    }),
  },
];

export function parseCodexModelListResponse(
  response: CodexSchema.V2ModelListResponse,
): ReadonlyArray<ServerProviderModel> {
  return response.data
    .toSorted((left, right) => Number(right.isDefault) - Number(left.isDefault))
    .map((model) => ({
      slug: model.model,
      name: toDisplayName(model),
      ...(model.modelSpecialty ? { modelSpecialty: model.modelSpecialty } : {}),
      isCustom: false,
      capabilities: mapCodexModelCapabilities(model),
    }));
}

function appendCustomCodexModels(
  models: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderModel> {
  if (customModels.length === 0) {
    return models;
  }

  const seen = new Set(models.map((model) => model.slug));
  const originalFallback = models.find((model) => model.capabilities)?.capabilities;
  const fallbackCapabilities = originalFallback
    ? createModelCapabilities({
        optionDescriptors: (originalFallback.optionDescriptors ?? []).flatMap((option) => {
          if (["contextWindow", "fastMode", "serviceTier"].includes(option.id)) return [];
          if (option.id === "reasoningEffort" && option.type === "select") {
            return [{ ...option, options: option.options.filter(({ id }) => id !== "persistent") }];
          }
          return [option];
        }),
      })
    : null;
  const customEntries: ServerProviderModel[] = [];
  for (const rawModel of customModels) {
    const slug = rawModel.trim();
    if (!slug || seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    const knownCustomModel = KNOWN_CUSTOM_CODEX_MODELS.get(slug);
    if (knownCustomModel) {
      customEntries.push(knownCustomModel);
      continue;
    }
    customEntries.push({
      slug,
      name: slug,
      isCustom: true,
      capabilities: fallbackCapabilities,
    });
  }
  return customEntries.length === 0 ? models : [...models, ...customEntries];
}

function parseCodexSkillsListResponse(
  response: CodexSchema.V2SkillsListResponse,
  cwd: string,
): ReadonlyArray<ServerProviderSkill> {
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const skills = matchingEntry
    ? matchingEntry.skills
    : response.data.flatMap((entry) => entry.skills);

  return skills.map((skill) => {
    const shortDescription =
      skill.shortDescription ?? skill.interface?.shortDescription ?? undefined;

    const parsedSkill: Types.Mutable<ServerProviderSkill> = {
      name: skill.name,
      path: skill.path,
      enabled: skill.enabled,
    };

    if (skill.description) {
      parsedSkill.description = skill.description;
    }
    if (skill.scope) {
      parsedSkill.scope = skill.scope;
    }
    if (skill.interface?.displayName) {
      parsedSkill.displayName = skill.interface.displayName;
    }
    if (shortDescription) {
      parsedSkill.shortDescription = shortDescription;
    }

    return parsedSkill;
  });
}

export const requestAllCodexModels = Effect.fn("requestAllCodexModels")(function* (
  requestPage: (
    cursor: string | undefined,
  ) => Effect.Effect<CodexSchema.V2ModelListResponse, CodexErrors.CodexAppServerError>,
) {
  const data: CodexSchema.V2ModelListResponse["data"][number][] = [];
  let cursor: string | null | undefined = undefined;

  do {
    const response: CodexSchema.V2ModelListResponse = yield* requestPage(cursor ?? undefined);
    data.push(...response.data);
    cursor = response.nextCursor;
  } while (cursor);

  return parseCodexModelListResponse({ data, nextCursor: null });
});

export function buildCodexProviderAppServerArgs(
  ossMode = false,
  modelProvider: CodexSettings["modelProvider"] = "openai",
): ReadonlyArray<string> {
  return ossMode
    ? [...CODEX_LMSTUDIO_ROOT_ARGS, "app-server"]
    : modelProvider !== "openai"
      ? ["app-server", "-c", `model_provider="${modelProvider}"`]
      : ["app-server"];
}

export function buildCodexInitializeParams(): CodexSchema.V1InitializeParams {
  return {
    clientInfo: {
      name: "cafecode_desktop",
      title: "Club Code Desktop",
      version: packageJson.version,
    },
    capabilities: {
      experimentalApi: true,
    },
  };
}

const probeCodexAppServerProvider = Effect.fn("probeCodexAppServerProvider")(function* (input: {
  readonly modelProvider?: CodexSettings["modelProvider"];
  readonly binaryPath: string;
  readonly ossMode?: boolean;
  readonly homePath?: string;
  readonly cwd: string;
  readonly customModels?: ReadonlyArray<string>;
  readonly catalogOnly?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
}) {
  // `~` is not shell-expanded when env vars are set via `child_process.spawn`,
  // so `CODEX_HOME=~/.codex_work` would reach codex verbatim and trip
  // "CODEX_HOME points to '~/.codex_work', but that path does not exist".
  // Expand here for parity with `CodexTextGeneration`/`CodexSessionRuntime`.
  const resolvedHomePath = input.homePath ? expandHomePath(input.homePath) : undefined;
  const clientContext = yield* Layer.build(
    CodexClient.layerCommand({
      command: input.binaryPath,
      args: buildCodexProviderAppServerArgs(input.ossMode, input.modelProvider),
      cwd: input.cwd,
      env: {
        ...(input.environment ?? process.env),
        ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
      },
    }),
  );
  const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
    Effect.provide(clientContext),
  );

  const initialize = yield* client.request("initialize", {
    clientInfo: {
      name: "cafecode_desktop",
      title: "Club Code Desktop",
      version: "0.1.0",
    },
    capabilities: {
      experimentalApi: true,
    },
  });
  yield* client.notify("initialized", undefined);

  // Extract the version string after the first '/' in userAgent, up to the next space or the end
  const versionMatch = initialize.userAgent.match(/\/([^\s]+)/);
  const version = versionMatch ? versionMatch[1] : undefined;

  const accountResponse: CodexSchema.V2GetAccountResponse = input.ossMode
    ? { account: null, requiresOpenaiAuth: false }
    : yield* client.request("account/read", {});
  if (!input.ossMode && !accountResponse.account && accountResponse.requiresOpenaiAuth) {
    return {
      account: accountResponse,
      version,
      models: appendCustomCodexModels([], input.customModels ?? []),
      skills: [],
    } satisfies CodexAppServerProviderSnapshot;
  }
  const listModels = requestAllCodexModels((cursor) =>
    client.request("model/list", cursor ? { cursor } : {}),
  );
  if (input.catalogOnly) {
    return {
      account: accountResponse,
      version,
      models: appendCustomCodexModels(yield* listModels, input.customModels ?? []),
      skills: [],
    } satisfies CodexAppServerProviderSnapshot;
  }

  const rateLimitsCheckedAt = DateTime.formatIso(yield* DateTime.now);
  const accountRateLimits =
    !input.ossMode &&
    (accountResponse.account?.type === "chatgpt" || accountResponse.account?.type === "apiKey")
      ? yield* client.request("account/rateLimits/read", undefined).pipe(
          Effect.map((response) => codexAppServerRateLimitsToServer(response, rateLimitsCheckedAt)),
          Effect.option,
        )
      : Option.none<ServerProviderAccountRateLimits>();

  const [skillsResponse, models] = yield* Effect.all(
    [
      client.request("skills/list", {
        cwds: [input.cwd],
      }),
      listModels,
    ],
    { concurrency: "unbounded" },
  );

  return {
    account: accountResponse,
    ...(Option.isSome(accountRateLimits) ? { accountRateLimits: accountRateLimits.value } : {}),
    version,
    models: appendCustomCodexModels(
      input.ossMode
        ? models.map((model) => ({
            ...model,
            capabilities: model.capabilities
              ? createModelCapabilities({
                  optionDescriptors:
                    model.capabilities.optionDescriptors?.filter(
                      (option) => option.id !== "contextWindow",
                    ) ?? [],
                })
              : null,
          }))
        : models,
      input.customModels ?? [],
    ),
    skills: parseCodexSkillsListResponse(skillsResponse, input.cwd),
  } satisfies CodexAppServerProviderSnapshot;
});

/**
 * Redeem one Codex usage-limit reset credit.
 *
 * The usage *badge* deliberately mirrors Codex's `wham/usage` HTTP read so
 * drawing a widget never spawns a hidden app-server. Redemption takes the
 * opposite trade on purpose: it is an irreversible, account-scoped mutation, so
 * it goes through the versioned `account/rateLimitResetCredit/consume` request —
 * the same contract Codex's own TUI uses — rather than an inferred REST body,
 * and lets codex own credential, base-URL, and account-id resolution.
 *
 * `attemptId` is forwarded as the upstream idempotency key: reusing it collapses
 * a retried attempt instead of spending a second credit.
 */
export const consumeCodexRateLimitResetCredit = Effect.fn("consumeCodexRateLimitResetCredit")(
  function* (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly cwd: string;
    readonly attemptId: string;
    readonly creditId?: string;
    readonly environment?: NodeJS.ProcessEnv;
  }) {
    // `~` is not shell-expanded for spawned env vars — mirror the probe path.
    const resolvedHomePath = input.homePath ? expandHomePath(input.homePath) : undefined;
    const clientContext = yield* Layer.build(
      CodexClient.layerCommand({
        command: input.binaryPath,
        args: buildCodexProviderAppServerArgs(),
        cwd: input.cwd,
        env: {
          ...(input.environment ?? process.env),
          ...(resolvedHomePath ? { CODEX_HOME: resolvedHomePath } : {}),
        },
      }),
    );
    const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
      Effect.provide(clientContext),
    );

    yield* client.request("initialize", buildCodexInitializeParams());
    yield* client.notify("initialized", undefined);

    const response = yield* client.request("account/rateLimitResetCredit/consume", {
      idempotencyKey: input.attemptId,
      ...(input.creditId ? { creditId: input.creditId } : {}),
    });
    return response.outcome;
  },
);

const customCodexModelsFromSettings = (codexSettings: CodexSettings): ServerProvider["models"] =>
  codexSettings.customModels
    .map((model) => model.trim())
    .filter((model, index, models) => model.length > 0 && models.indexOf(model) === index)
    .map((model) => ({
      slug: model,
      name: model,
      isCustom: true,
      capabilities: null,
    }));

export const fallbackCodexModelsFromSettings = (
  codexSettings: CodexSettings,
  cliVersion?: string | null,
): ServerProvider["models"] =>
  appendCustomCodexModels(
    STATIC_CODEX_MODELS.map((model) => {
      const descriptor = codexContextWindowDescriptor(model.slug);
      return descriptor
        ? {
            ...model,
            capabilities: createModelCapabilities({
              optionDescriptors: [...(model.capabilities?.optionDescriptors ?? []), descriptor],
            }),
          }
        : model;
    }).filter((model) => {
      // Gate only the cold-start fallback. The account's live native catalog
      // remains authoritative, including models delivered ahead of a CLI update.
      const minimumVersion = MINIMUM_STATIC_CODEX_MODEL_VERSIONS[model.slug];
      return (
        !minimumVersion ||
        (!!cliVersion &&
          parseSemver(cliVersion) !== null &&
          compareSemverVersions(cliVersion, minimumVersion) >= 0)
      );
    }),
    codexSettings.customModels,
  );

const configuredCodexModels = (
  codexSettings: CodexSettings,
  cliVersion?: string | null,
): ServerProvider["models"] => {
  if (codexSettings.ossMode) return [];
  if (codexSettings.modelProvider !== "openai") return customCodexModelsFromSettings(codexSettings);
  return fallbackCodexModelsFromSettings(codexSettings, cliVersion);
};

export function parseLmStudioModelInventory(
  openAiPayload: unknown,
  nativePayload?: unknown,
): ReadonlyArray<ServerProviderModel> | null {
  let openAiModels: typeof LmStudioOpenAiModelList.Type;
  try {
    openAiModels = decodeLmStudioOpenAiModelList(openAiPayload);
  } catch {
    return null;
  }

  let nativeModels: (typeof LmStudioNativeModelList.Type)["models"] | undefined;
  if (nativePayload !== undefined) {
    try {
      nativeModels = decodeLmStudioNativeModelList(nativePayload).models;
    } catch {
      // The OpenAI-compatible endpoint is the callable inventory boundary.
      // Native metadata is optional enrichment used to exclude embedding
      // models and render friendly names on modern LM Studio versions.
    }
  }

  const nativeById = new Map<
    string,
    { readonly type: "llm" | "embedding"; readonly name: string }
  >();
  for (const model of nativeModels ?? []) {
    const metadata = { type: model.type, name: model.display_name.trim() || model.key };
    nativeById.set(model.key, metadata);
    for (const loaded of model.loaded_instances) {
      nativeById.set(loaded.id, metadata);
    }
  }

  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const candidate of openAiModels.data) {
    const id = candidate.id.trim();
    if (
      id.length === 0 ||
      id.length > MAX_LM_STUDIO_MODEL_ID_LENGTH ||
      seen.has(id) ||
      models.length >= MAX_LM_STUDIO_DISCOVERED_MODELS
    ) {
      continue;
    }
    const metadata = nativeById.get(id);
    if (metadata?.type === "embedding") {
      continue;
    }
    seen.add(id);
    models.push({
      slug: id,
      name: metadata?.name ?? id,
      isCustom: false,
      capabilities: null,
    });
  }
  return models;
}

const readBoundedLmStudioJson = Effect.fn("readBoundedLmStudioJson")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const collected = yield* response.stream.pipe(
    Stream.runFoldEffect<
      {
        readonly chunks: Uint8Array<ArrayBufferLike>[];
        readonly bytes: number;
      },
      Uint8Array<ArrayBufferLike>,
      Error,
      never
    >(
      () => ({ chunks: [], bytes: 0 }),
      (state, chunk) => {
        const nextBytes = state.bytes + chunk.byteLength;
        if (nextBytes > MAX_LM_STUDIO_MODEL_RESPONSE_BYTES) {
          return Effect.fail(
            new Error(
              `LM Studio model inventory exceeded ${MAX_LM_STUDIO_MODEL_RESPONSE_BYTES} bytes.`,
            ),
          );
        }
        state.chunks.push(chunk);
        return Effect.succeed({
          chunks: state.chunks,
          bytes: nextBytes,
        });
      },
    ),
  );
  return yield* Effect.try({
    try: (): unknown =>
      JSON.parse(Buffer.concat(collected.chunks, collected.bytes).toString("utf8")),
    catch: (cause) => cause,
  });
});

/**
 * Fetch one LM Studio JSON resource within a single, full-response timeout.
 *
 * Redirects are deliberately disabled. Re-validating only the configured URL
 * is not enough if an otherwise valid loopback/private endpoint can redirect
 * discovery to a cloud metadata host or another untrusted destination.
 */
const requestLmStudioJson = (
  url: string,
  client: HttpClient.HttpClient,
): Effect.Effect<LmStudioHttpJsonResult> =>
  Effect.gen(function* () {
    const responseResult = yield* client
      .execute(
        HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("accept", "application/json")),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.result,
      );
    if (Result.isFailure(responseResult)) {
      return { status: "offline" } as const;
    }

    const response = responseResult.success;
    if (response.status < 200 || response.status >= 300) {
      return { status: "http-error", statusCode: response.status } as const;
    }

    const payloadResult = yield* readBoundedLmStudioJson(response).pipe(Effect.result);
    if (Result.isFailure(payloadResult)) {
      return { status: "invalid-response" } as const;
    }
    return { status: "ok", payload: payloadResult.success } as const;
  }).pipe(
    Effect.timeoutOption(Duration.millis(LM_STUDIO_DISCOVERY_TIMEOUT_MS)),
    Effect.map(Option.getOrElse((): LmStudioHttpJsonResult => ({ status: "offline" }))),
  );

/**
 * Discover the exact models currently exposed by an LM Studio inference
 * server. `/v1/models` is the callable inventory (and includes downloaded
 * models only when LM Studio JIT loading is enabled). The optional native
 * metadata request distinguishes chat LLMs from embedding-only models.
 *
 * This does not start LM Studio or load a model. Provider status remains
 * honest when the external server is stopped, empty, or requires an API
 * token that Codex's built-in `lmstudio` transport cannot send.
 */
export const discoverLmStudioModels = Effect.fn("discoverLmStudioModels")(function* (
  baseUrl: string,
  client: HttpClient.HttpClient,
): Effect.fn.Return<LmStudioModelDiscovery> {
  const normalizedBaseUrl = normalizeLmStudioBaseUrl(baseUrl);
  const modelsUrl = `${normalizedBaseUrl}/models`;
  const openAiResult = yield* requestLmStudioJson(modelsUrl, client);
  if (openAiResult.status === "offline") {
    return {
      status: "offline",
      models: [],
      message: `LM Studio did not answer at ${normalizedBaseUrl}. Start its local server, then refresh provider status.`,
    };
  }
  if (
    openAiResult.status === "http-error" &&
    (openAiResult.statusCode === 401 || openAiResult.statusCode === 403)
  ) {
    return {
      status: "authentication-required",
      models: [],
      message:
        "LM Studio requires authentication, but Codex's built-in LM Studio provider cannot send LM Studio API tokens. Disable Require Authentication or use an independently protected loopback/private-network endpoint.",
    };
  }
  if (openAiResult.status === "http-error") {
    return {
      status: "offline",
      models: [],
      message: `LM Studio returned HTTP ${openAiResult.statusCode} at ${normalizedBaseUrl}. Redirects are not followed; check the server URL, then refresh provider status.`,
    };
  }
  if (openAiResult.status === "invalid-response") {
    return {
      status: "invalid-response",
      models: [],
      message:
        "LM Studio returned invalid or oversized model-list JSON. Update LM Studio and refresh provider status.",
    };
  }

  const nativeUrl = new URL(normalizedBaseUrl);
  // Preserve any reverse-proxy path in a validated API root. For example,
  // `https://models.example.test/team/v1` maps to
  // `/team/api/v1/models`, not the origin-root `/api/v1/models`.
  nativeUrl.pathname = `${nativeUrl.pathname.slice(0, -"/v1".length)}/api/v1/models`;
  nativeUrl.search = "";
  nativeUrl.hash = "";
  const nativeResult = yield* requestLmStudioJson(nativeUrl.toString(), client);
  const nativePayload = nativeResult.status === "ok" ? nativeResult.payload : undefined;

  const models = parseLmStudioModelInventory(openAiResult.payload, nativePayload);
  if (models === null) {
    return {
      status: "invalid-response",
      models: [],
      message:
        "LM Studio returned an unsupported model-list shape. Update LM Studio and refresh provider status.",
    };
  }
  if (models.length === 0) {
    return {
      status: "empty",
      models: [],
      message:
        "LM Studio is online but exposes no chat models. Load a chat model or enable Just-In-Time model loading, then refresh provider status.",
    };
  }
  return {
    status: "ready",
    models,
    message: `LM Studio is online with ${models.length} available chat model${models.length === 1 ? "" : "s"}.`,
  };
});

export function reconcileLmStudioModelDiscovery(
  provider: ServerProviderDraft,
  discovery: LmStudioModelDiscovery,
): ServerProviderDraft {
  if (!provider.enabled || provider.status === "disabled") {
    return provider;
  }
  if (provider.status === "error") {
    // Model discovery can refine a healthy Codex app-server snapshot, but it
    // cannot erase an app-server failure. A reachable, empty LM Studio server
    // does not make a failed Codex runtime usable.
    return { ...provider, models: [] };
  }
  if (discovery.status === "ready") {
    return {
      ...provider,
      status: "ready",
      models: discovery.models,
      message: discovery.message,
    };
  }
  return {
    ...provider,
    status: discovery.status === "empty" ? "warning" : "error",
    models: [],
    message: discovery.message,
  };
}

/**
 * Status check for an enabled Codex OSS (LM Studio) instance.
 *
 * It deliberately does not start `codex app-server`. Codex 0.166 blocks
 * app-server startup until the per-home state database has indexed every
 * rollout under `sessions/` (`codex-rs/rollout/src/state_db.rs`,
 * `wait_for_backfill_gate`). A Club shadow home shares the user's full
 * session history, so a fresh home can need minutes for that one-time index.
 * The old status probe started app-server under the 10-second
 * `AUTH_PROBE_TIMEOUT_MS` bound. It then reported a timeout error, so
 * reconciliation hid every LM Studio model. Its kill also left the indexing
 * lease held for 15 minutes (`BACKFILL_LEASE_SECONDS`), and the next
 * five-minute probe repeated the same claim-and-kill cycle. Because the
 * picker was empty, no session ever started that could finish the index.
 *
 * The cheap `codex --version` check matches the non-OSS badge path. LM
 * Studio's `/v1/models` response remains the only callable inventory. The
 * first real session runs app-server without a status deadline, so it can
 * finish the one-time index for this home.
 */
export const checkCodexOssProviderStatus = Effect.fn("checkCodexOssProviderStatus")(function* (
  codexSettings: CodexSettings,
  client: HttpClient.HttpClient,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const [provider, discovery] = yield* Effect.all(
    [
      checkCodexCliProviderStatus(codexSettings, environment),
      discoverLmStudioModels(codexSettings.ossBaseUrl, client),
    ],
    { concurrency: "unbounded" },
  );
  return reconcileLmStudioModelDiscovery(provider, discovery);
});

export function makeCodexHealthProbeCommand(
  codexSettings: CodexSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
): ChildProcess.StandardCommand {
  const resolvedHomePath = codexSettings.homePath ? expandHomePath(codexSettings.homePath) : "";
  return ChildProcess.make(codexSettings.binaryPath, [...args], {
    env: {
      ...environment,
      ...(resolvedHomePath.length > 0 ? { CODEX_HOME: resolvedHomePath } : {}),
    },
    shell: process.platform === "win32",
    // POSIX probes use their own process group so cleanup reaches descendants;
    // Windows keeps the platform default (no `detached`) and relies on the
    // platform child-tree termination path. The scoped backstop is SIGKILL
    // because `runCodexCommand` performs the graceful, bounded
    // SIGTERM -> SIGKILL sequence before scope release.
    killSignal: "SIGKILL",
    detached: process.platform !== "win32",
  });
}

const runCodexCommand = Effect.fn("runCodexCommand")(function* (
  codexSettings: CodexSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const command = makeCodexHealthProbeCommand(codexSettings, args, environment);
  return yield* spawnAndCollect(codexSettings.binaryPath, command, {
    terminationGrace: CODEX_HEALTH_PROBE_TERMINATION_GRACE,
  });
});

function codexAuthProbeStatusFromLoginStatusResult(result: {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
  readonly authEmail?: string | undefined;
}): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const output = `${result.stdout}\n${result.stderr}`.trim();
  const normalized = output.toLowerCase();

  // Keep this parser aligned with upstream Codex CLI `codex login status`.
  // As of codex-cli 0.133.0, `codex-rs/cli/src/login.rs` prints one of:
  // "Logged in using ChatGPT", "Logged in using an API key - ...",
  // "Logged in using access token", or "Not logged in".
  if (result.code === 0) {
    if (normalized.includes("chatgpt")) {
      return {
        status: "ready",
        auth: {
          status: "authenticated",
          type: "chatgpt",
          label: "ChatGPT Subscription",
          ...(result.authEmail ? { email: result.authEmail } : {}),
        },
      };
    }

    if (normalized.includes("api key")) {
      return {
        status: "ready",
        auth: {
          status: "authenticated",
          type: "apiKey",
          label: "OpenAI API Key",
        },
      };
    }

    if (normalized.includes("access token")) {
      return {
        status: "ready",
        auth: {
          status: "authenticated",
          type: "accessToken",
          label: "Codex Access Token",
        },
      };
    }

    return {
      status: "warning",
      auth: { status: "unknown" },
      message: output
        ? `Codex CLI login status returned an unrecognized success response: ${output}`
        : "Codex CLI login status returned an unrecognized success response.",
    };
  }

  if (normalized.includes("not logged in")) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    };
  }

  const detail = detailFromResult(result);
  return {
    status: "error",
    auth: { status: "unknown" },
    message: detail
      ? `Codex CLI login status check failed. ${detail}`
      : "Codex CLI login status check failed.",
  };
}

const makePendingCodexProvider = (
  codexSettings: CodexSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    const models = configuredCodexModels(codexSettings);

    if (!codexSettings.enabled) {
      return buildServerProvider({
        presentation: CODEX_PRESENTATION,
        enabled: false,
        checkedAt,
        models,
        skills: [],
        probe: {
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          message: "Codex is disabled in Club Code settings.",
        },
      });
    }

    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex provider status has not been checked in this session yet.",
      },
    });
  });

function accountProbeStatus(account: CodexAppServerProviderSnapshot["account"]): {
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProvider["auth"];
  readonly message?: string;
} {
  const authLabel = codexAccountAuthLabel(account.account);
  const authEmail = codexAccountEmail(account.account);
  const auth = {
    status: account.account ? ("authenticated" as const) : ("unknown" as const),
    ...(account.account?.type ? { type: account.account?.type } : {}),
    ...(authLabel ? { label: authLabel } : {}),
    ...(authEmail ? { email: authEmail } : {}),
  } satisfies ServerProvider["auth"];

  if (account.account) {
    return { status: "ready", auth };
  }

  if (account.requiresOpenaiAuth) {
    return {
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    };
  }

  return { status: "ready", auth };
}

export const checkCodexProviderStatus = Effect.fn("checkCodexProviderStatus")(function* (
  codexSettings: CodexSettings,
  probe: (input: {
    readonly modelProvider?: CodexSettings["modelProvider"];
    readonly binaryPath: string;
    readonly ossMode?: boolean;
    readonly homePath?: string;
    readonly cwd: string;
    readonly customModels: ReadonlyArray<string>;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexAppServerProviderSnapshot,
    CodexErrors.CodexAppServerError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  > = probeCodexAppServerProvider,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ServerProviderDraft,
  ServerSettingsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  // An OSS instance's callable inventory comes only from LM Studio. Never
  // surface Codex custom models while its runtime is pending, failed, or
  // disabled; those slugs may be cloud-only and are not provider evidence.
  const emptyModels = codexSettings.ossMode ? [] : customCodexModelsFromSettings(codexSettings);

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in Club Code settings.",
      },
    });
  }

  const probeResult = yield* probe({
    binaryPath: codexSettings.binaryPath,
    ossMode: codexSettings.ossMode,
    modelProvider: codexSettings.modelProvider,
    homePath: codexSettings.homePath,
    cwd: process.cwd(),
    customModels: codexSettings.customModels,
    environment,
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(Duration.millis(AUTH_PROBE_TIMEOUT_MS)),
    Effect.result,
  );

  if (Result.isFailure(probeResult)) {
    const error = probeResult.failure;
    const installed = !isCodexAppServerSpawnError(error);
    const missingMessage =
      codexSettings.runtimeSource === "bundled"
        ? "Club Code bundled Codex runtime is not installed or not configured."
        : "Codex CLI (`codex`) is not installed or not on PATH.";
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: installed
          ? `Codex app-server provider probe failed: ${error.message}.`
          : missingMessage,
      },
    });
  }

  if (Option.isNone(probeResult.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: emptyModels,
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Timed out while checking Codex app-server provider status.",
      },
    });
  }

  const snapshot = probeResult.success.value;
  if (codexSettings.ossMode) {
    const hasModels = snapshot.models.length > 0;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models: snapshot.models,
      skills: snapshot.skills,
      probe: {
        installed: true,
        version: snapshot.version ?? null,
        status: hasModels ? "ready" : "warning",
        auth: {
          status: "unknown",
          type: "local",
          label: "LM Studio / Codex OSS",
        },
        message: hasModels
          ? "Local model mode is active through Codex OSS and LM Studio."
          : "Codex OSS reported no local models. Load a model in LM Studio and refresh provider status.",
      },
    });
  }
  const accountStatus = accountProbeStatus(snapshot.account);

  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models: snapshot.models,
    skills: snapshot.skills,
    probe: {
      installed: true,
      version: snapshot.version ?? null,
      status: accountStatus.status,
      auth: accountStatus.auth,
      ...(snapshot.accountRateLimits ? { accountRateLimits: snapshot.accountRateLimits } : {}),
      ...(accountStatus.message ? { message: accountStatus.message } : {}),
    },
  });
});

export const readCodexNativeModelCatalog = Effect.fn("readCodexNativeModelCatalog")(function* (
  settings: CodexSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const result = yield* probeCodexAppServerProvider({
    binaryPath: settings.binaryPath,
    cwd,
    modelProvider: settings.modelProvider,
    homePath: settings.homePath,
    customModels: settings.customModels,
    catalogOnly: true,
    environment,
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(Duration.millis(AUTH_PROBE_TIMEOUT_MS)),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(result)) return undefined;
  const { account, models, version } = result.value;
  if (!version || (!account.account && account.requiresOpenaiAuth)) return undefined;
  return { models, version, auth: accountProbeStatus(account).auth };
});

export const checkCodexCliProviderStatus = Effect.fn("checkCodexCliProviderStatus")(function* (
  codexSettings: CodexSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  let models = configuredCodexModels(codexSettings);

  if (!codexSettings.enabled) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Codex is disabled in Club Code settings.",
      },
    });
  }

  const versionProbe = yield* runCodexCommand(codexSettings, ["--version"], environment).pipe(
    Effect.timeoutOption(DEFAULT_TIMEOUT_MS),
    Effect.result,
  );

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Codex CLI (`codex`) is not installed or not on PATH."
          : `Failed to execute Codex CLI health check: ${error instanceof Error ? error.message : String(error)}.`,
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Codex CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const versionResult = versionProbe.success.value;
  const parsedVersion = parseGenericCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
  models = configuredCodexModels(codexSettings, parsedVersion);
  if (versionResult.code !== 0) {
    const detail = detailFromResult(versionResult);
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        message: detail
          ? `Codex CLI is installed but failed to run. ${detail}`
          : "Codex CLI is installed but failed to run.",
      },
    });
  }

  if (codexSettings.ossMode) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: {
          status: "unknown",
          type: "local",
          label: "LM Studio / Codex OSS",
        },
        message:
          "Local model mode is configured. Club Code has not checked LM Studio availability or its model list yet.",
      },
    });
  }

  if (codexSettings.modelProvider !== "openai") {
    const label =
      codexSettings.modelProvider === "gcp" ? "Google Cloud Vertex AI" : "Amazon Bedrock";
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: true,
      checkedAt,
      models: customCodexModelsFromSettings(codexSettings),
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: { status: "unknown", label },
        message: "Refresh this provider to check Codex authentication and available models.",
      },
    });
  }
  const loginStatusProbe = yield* runCodexCommand(
    codexSettings,
    ["login", "status"],
    environment,
  ).pipe(Effect.timeoutOption(DEFAULT_TIMEOUT_MS), Effect.result);

  if (Result.isFailure(loginStatusProbe)) {
    const error = loginStatusProbe.failure;
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        message: `Failed to execute Codex CLI login status check: ${error instanceof Error ? error.message : String(error)}.`,
      },
    });
  }

  if (Option.isNone(loginStatusProbe.success)) {
    return buildServerProvider({
      presentation: CODEX_PRESENTATION,
      enabled: codexSettings.enabled,
      checkedAt,
      models,
      skills: [],
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: { status: "unknown" },
        message: CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE,
      },
    });
  }

  const authEmail = yield* readCodexAuthEmail(codexSettings, environment);
  const accountStatus = codexAuthProbeStatusFromLoginStatusResult({
    ...loginStatusProbe.success.value,
    ...(authEmail ? { authEmail } : {}),
  });
  const accountRateLimits =
    accountStatus.auth.status === "authenticated" && accountStatus.auth.type === "chatgpt"
      ? yield* readCodexAccountRateLimits(codexSettings, environment, checkedAt)
      : undefined;
  return buildServerProvider({
    presentation: CODEX_PRESENTATION,
    enabled: codexSettings.enabled,
    checkedAt,
    models,
    skills: [],
    probe: {
      installed: true,
      version: parsedVersion,
      status: accountStatus.status,
      auth: accountStatus.auth,
      ...(accountRateLimits ? { accountRateLimits } : {}),
      ...(accountStatus.message ? { message: accountStatus.message } : {}),
    },
  });
});

/**
 * A login-status timeout is different from a conclusive authentication
 * failure: Codex sessions may remain usable and the bounded subprocess simply
 * failed to answer in time. Keep this classification colocated with the probe
 * that emits it so the managed provider never has to infer lifecycle meaning
 * from arbitrary provider output.
 */
export const isCodexCliLoginStatusProbeInconclusive = (snapshot: ServerProvider): boolean =>
  snapshot.driver === ProviderDriverKind.make("codex") &&
  snapshot.installed &&
  snapshot.status === "warning" &&
  snapshot.auth.status === "unknown" &&
  snapshot.message === CODEX_CLI_LOGIN_STATUS_TIMEOUT_MESSAGE;

// NOTE: the singleton `CodexProviderLive` Layer has been removed as part of
// the per-instance-driver refactor. `CodexDriver.create()` builds a managed
// snapshot per instance (each with its own `CodexSettings`) and hands the
// resulting `ServerProviderShape` back as `ProviderInstance.snapshot`.
//
// `CodexDriver` uses `makePendingCodexProvider` plus the lightweight
// `checkCodexCliProviderStatus` path for normal startup snapshots. The full
// app-server status probe remains exported for targeted diagnostics and tests
// that need account/model metadata from Codex RPC itself.
export { makePendingCodexProvider };
