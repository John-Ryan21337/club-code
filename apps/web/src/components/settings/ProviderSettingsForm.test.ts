import { describe, expect, it } from "vitest";
import { GROK_API_DRIVER_KIND, ProviderDriverKind } from "@cafecode/contracts";

import { DRIVER_OPTION_BY_VALUE } from "./providerDriverMeta";
import {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  readProviderConfigBoolean,
  readProviderConfigNumber,
  readProviderConfigString,
  validateProviderSettingsFieldValue,
} from "./ProviderSettingsForm";

describe("ProviderSettingsForm helpers", () => {
  it.each(["gemini", "axiom"])("shows an executable field for opt-in %s", (kind) => {
    const definition = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make(kind)];
    expect(definition).toBeDefined();
    expect(deriveProviderSettingsFields(definition!)).toMatchObject([
      { key: "binaryPath", label: "CLI executable", control: "text" },
    ]);
  });

  it("exposes the exact xAI model and separate paid consent for Grok API", () => {
    const definition = DRIVER_OPTION_BY_VALUE[GROK_API_DRIVER_KIND];
    expect(definition).toBeDefined();
    expect(deriveProviderSettingsFields(definition!)).toMatchObject([
      { key: "model", label: "xAI model ID", control: "text" },
      { key: "allowPaidUsage", label: "Allow paid xAI API requests", control: "switch" },
    ]);
  });

  it("derives visible provider config fields from the client definition schema", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];

    expect(codex).toBeDefined();
    expect(deriveProviderSettingsFields(codex!).map((field) => field.key)).toEqual([
      "runtimeSource",
      "binaryPath",
      "ossMode",
      "modelProvider",
      "ossBaseUrl",
      "homePath",
      "shadowHomePath",
      "autoCompactTokenLimit",
      "ultraCaching",
      "allowPaidUsage",
    ]);
  });

  it("sources labels and descriptions from schema annotations", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();

    const fields = deriveProviderSettingsFields(claude!);
    const runtimeSource = fields.find((field) => field.key === "runtimeSource");
    const launchArgs = fields.find((field) => field.key === "launchArgs");

    expect(runtimeSource).toMatchObject({
      label: "Runtime",
      description: "Choose the Claude CLI runtime used by this instance.",
      control: "select",
      defaultStringValue: "system",
      options: [
        {
          value: "system",
          label: "System CLI",
          description: "Use the provider CLI from PATH or the configured binary path.",
        },
        {
          value: "bundled",
          label: "Bundled runtime",
          description: "Use Club Code's managed Windows runtime and provider install.",
        },
      ],
    });
    expect(launchArgs).toMatchObject({
      label: "Launch arguments",
      description: "Additional CLI arguments passed on session start.",
      control: "text",
    });
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const claude = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("claudeAgent")];
    expect(claude).toBeDefined();

    const launchArgs = deriveProviderSettingsFields(claude!).find(
      (field) => field.key === "launchArgs",
    );
    expect(launchArgs).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, launchArgs: "--verbose" },
      launchArgs!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("omits select fields when they are reset to their default value", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const runtimeSource = deriveProviderSettingsFields(codex!).find(
      (field) => field.key === "runtimeSource",
    );
    expect(runtimeSource).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, runtimeSource: "bundled" },
      runtimeSource!,
      "system",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("reads non-string config values as blank strings", () => {
    expect(readProviderConfigString({ binaryPath: 123 }, "binaryPath")).toBe("");
  });

  it("omits false boolean fields when clearWhenEmpty is omit", () => {
    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, experimental: true },
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: false,
      },
      false,
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("omits true boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, experimental: false },
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      true,
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });

  it("preserves false boolean fields when clearWhenEmpty is persist", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "persist",
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });

  it("reads non-boolean config values as false booleans", () => {
    expect(readProviderConfigBoolean({ experimental: "true" }, "experimental")).toBe(false);
  });

  it("reads missing boolean config values from the supplied default", () => {
    expect(readProviderConfigBoolean({}, "experimental", true)).toBe(true);
  });

  it("sources the Codex auto-compact token limit as a labeled numeric field", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();

    const field = deriveProviderSettingsFields(codex!).find(
      (candidate) => candidate.key === "autoCompactTokenLimit",
    );

    expect(field).toMatchObject({
      label: "Auto-compact token limit",
      description:
        "Controls when Codex automatically compacts Cafe-managed threads. Default is 200,000 tokens.",
      control: "number",
      defaultNumberValue: 200_000,
      step: 1_000,
      minimum: 1,
      integerOnly: true,
    });
  });

  it("stores valid numeric field input as a number", () => {
    const field = {
      key: "autoCompactTokenLimit",
      control: "number",
      label: "Auto-compact token limit",
      clearWhenEmpty: "omit",
      defaultNumberValue: 200_000,
      minimum: 1,
      integerOnly: true,
    } as const;

    expect(nextProviderConfigWithFieldValue({ forkOwned: 1 }, field, "150000")).toEqual({
      forkOwned: 1,
      autoCompactTokenLimit: 150_000,
    });
  });

  it("omits numeric fields reset to their decoded default", () => {
    const field = {
      key: "autoCompactTokenLimit",
      control: "number",
      label: "Auto-compact token limit",
      clearWhenEmpty: "omit",
      defaultNumberValue: 200_000,
      minimum: 1,
      integerOnly: true,
    } as const;

    expect(
      nextProviderConfigWithFieldValue(
        { forkOwned: 1, autoCompactTokenLimit: 150_000 },
        field,
        "200000",
      ),
    ).toEqual({ forkOwned: 1 });
  });

  it("clears numeric fields when the input is emptied", () => {
    const field = {
      key: "autoCompactTokenLimit",
      control: "number",
      label: "Auto-compact token limit",
      clearWhenEmpty: "omit",
      defaultNumberValue: 200_000,
      minimum: 1,
      integerOnly: true,
    } as const;

    expect(
      nextProviderConfigWithFieldValue({ forkOwned: 1, autoCompactTokenLimit: 150_000 }, field, ""),
    ).toEqual({ forkOwned: 1 });
  });

  it.each(["NaN", "Infinity", "-Infinity", "1.5", "0", "-5", "abc"])(
    "rejects invalid numeric field input %s without persisting it",
    (rawValue) => {
      const field = {
        key: "autoCompactTokenLimit",
        control: "number",
        label: "Auto-compact token limit",
        clearWhenEmpty: "omit",
        defaultNumberValue: 200_000,
        minimum: 1,
        integerOnly: true,
      } as const;

      expect(
        nextProviderConfigWithFieldValue(
          { forkOwned: 1, autoCompactTokenLimit: 150_000 },
          field,
          rawValue,
        ),
      ).toEqual({ forkOwned: 1, autoCompactTokenLimit: 150_000 });
    },
  );

  it("allows finite fractional and negative values when a numeric field declares no constraints", () => {
    const field = {
      key: "offset",
      control: "number",
      label: "Offset",
      clearWhenEmpty: "omit",
    } as const;

    expect(nextProviderConfigWithFieldValue({}, field, "-1.5")).toEqual({ offset: -1.5 });
  });

  it("reads numeric config values with a fallback default", () => {
    expect(
      readProviderConfigNumber(
        { autoCompactTokenLimit: 150_000 },
        "autoCompactTokenLimit",
        200_000,
      ),
    ).toBe(150_000);
    expect(readProviderConfigNumber({}, "autoCompactTokenLimit", 200_000)).toBe(200_000);
    expect(
      readProviderConfigNumber(
        { autoCompactTokenLimit: "not-a-number" },
        "autoCompactTokenLimit",
        200_000,
      ),
    ).toBe(200_000);
  });

  it("rejects an unsafe LM Studio URL before an existing instance config is replaced", () => {
    const codex = DRIVER_OPTION_BY_VALUE[ProviderDriverKind.make("codex")];
    expect(codex).toBeDefined();
    const field = deriveProviderSettingsFields(codex!).find(
      (candidate) => candidate.key === "ossBaseUrl",
    );
    expect(field).toBeDefined();

    expect(validateProviderSettingsFieldValue(field!, "http://models.example.com/v1")).toMatch(
      /literal private\/loopback IP/,
    );
    expect(validateProviderSettingsFieldValue(field!, "http://192.168.20.15:1234/v1")).toBeNull();
    // Clearing an optional stored override intentionally restores the decoded
    // loopback default instead of persisting an invalid empty value.
    expect(validateProviderSettingsFieldValue(field!, "")).toBeNull();
  });
});
