import { readFileSync } from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";
import { afterEach, beforeEach, vi } from "vitest";

import {
  MANAGED_WINDOWS_NODE_VERSION,
  createBuildConfig,
  desktopArtifactListSatisfiesTarget,
  makeWindowsArchiveExtractionCommand,
  resolveBuildOptions,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
  resolveDesktopRuntimeDependencies,
  resolveDesktopUpdateChannel,
  resolveGitHubPublishConfig,
  resolveLinuxDesktopBuildConfig,
  resolveMacDesktopBuildConfig,
  resolveManagedWindowsNodeArchive,
  resolveMockUpdateServerPort,
  resolveMockUpdateServerUrl,
  shouldStageWindowsManagedRuntime,
} from "./build-desktop-artifact.ts";
import { BRAND_ASSET_PATHS } from "./lib/brand-assets.ts";

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  beforeEach(() => {
    // CI supplies GITHUB_REPOSITORY; each case must choose its own updater source.
    vi.stubEnv("CAFE_CODE_DESKTOP_UPDATE_REPOSITORY", undefined);
    vi.stubEnv("GITHUB_REPOSITORY", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("emits official updater metadata when repository settings are absent", () => {
    assert.deepStrictEqual(resolveGitHubPublishConfig("latest"), {
      provider: "github",
      owner: "cafeai",
      repo: "cafe-code",
      releaseType: "release",
    });
    assert.deepStrictEqual(resolveGitHubPublishConfig("nightly"), {
      provider: "github",
      owner: "cafeai",
      repo: "cafe-code",
      releaseType: "prerelease",
      channel: "nightly",
    });
  });

  it("uses the GitHub workflow repository for fork releases", () => {
    vi.stubEnv("GITHUB_REPOSITORY", "John-Ryan21337/club-code");
    assert.deepStrictEqual(resolveGitHubPublishConfig("latest"), {
      provider: "github",
      owner: "John-Ryan21337",
      repo: "club-code",
      releaseType: "release",
    });
    assert.deepStrictEqual(resolveGitHubPublishConfig("nightly"), {
      provider: "github",
      owner: "John-Ryan21337",
      repo: "club-code",
      releaseType: "prerelease",
      channel: "nightly",
    });
  });

  it("prefers an explicit updater repository over the workflow repository", () => {
    vi.stubEnv("CAFE_CODE_DESKTOP_UPDATE_REPOSITORY", " release-owner/desktop-releases ");
    vi.stubEnv("GITHUB_REPOSITORY", "John-Ryan21337/club-code");
    assert.deepStrictEqual(resolveGitHubPublishConfig("latest"), {
      provider: "github",
      owner: "release-owner",
      repo: "desktop-releases",
      releaseType: "release",
    });
  });

  it("ignores blank repository settings when selecting the fallback", () => {
    vi.stubEnv("CAFE_CODE_DESKTOP_UPDATE_REPOSITORY", "  ");
    vi.stubEnv("GITHUB_REPOSITORY", " John-Ryan21337/club-code ");
    assert.equal(resolveGitHubPublishConfig("latest")?.owner, "John-Ryan21337");
    assert.equal(resolveGitHubPublishConfig("latest")?.repo, "club-code");

    vi.stubEnv("GITHUB_REPOSITORY", "  ");
    assert.deepStrictEqual(resolveGitHubPublishConfig("latest"), {
      provider: "github",
      owner: "cafeai",
      repo: "cafe-code",
      releaseType: "release",
    });
  });

  it("does not replace a malformed explicit target with another updater repository", () => {
    vi.stubEnv("CAFE_CODE_DESKTOP_UPDATE_REPOSITORY", "invalid/owner/repository");
    vi.stubEnv("GITHUB_REPOSITORY", "John-Ryan21337/club-code");
    assert.equal(resolveGitHubPublishConfig("latest"), undefined);
  });

  it.effect("stamps the same configured publish identity into the packaged manifest", () =>
    Effect.gen(function* () {
      for (const [workflowRepository, explicitRepository, owner, repo] of [
        [undefined, undefined, "cafeai", "cafe-code"],
        ["John-Ryan21337/club-code", undefined, "John-Ryan21337", "club-code"],
        [
          "John-Ryan21337/club-code",
          "release-owner/desktop-releases",
          "release-owner",
          "desktop-releases",
        ],
      ]) {
        vi.stubEnv("GITHUB_REPOSITORY", workflowRepository);
        vi.stubEnv("CAFE_CODE_DESKTOP_UPDATE_REPOSITORY", explicitRepository);
        const config = yield* createBuildConfig(
          "win",
          "nsis",
          "0.0.17-nightly.20260413.42",
          false,
          false,
          undefined,
        );
        assert.deepStrictEqual(config.extraMetadata, {
          cafeCodeUpdateTarget: { provider: "github", owner, repo },
        });
        assert.deepStrictEqual(config.publish, [
          {
            provider: "github",
            owner,
            repo,
            releaseType: "prerelease",
            channel: "nightly",
          },
        ]);
      }
    }),
  );

  it("resolves the dedicated nightly updater channel from nightly versions", () => {
    assert.equal(resolveDesktopUpdateChannel("0.0.17-nightly.20260413.42"), "nightly");
    assert.equal(resolveDesktopUpdateChannel("0.0.17"), "latest");
  });

  it("switches desktop packaging product names to nightly for nightly builds", () => {
    assert.equal(resolveDesktopProductName("0.0.17"), "Club Code (Alpha)");
    assert.equal(resolveDesktopProductName("0.0.17-nightly.20260413.42"), "Club Code (Nightly)");
  });

  it("switches desktop packaging icons to the nightly artwork for nightly versions", () => {
    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17"), {
      macIconPng: BRAND_ASSET_PATHS.productionMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.productionLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.productionWindowsIconIco,
    });

    assert.deepStrictEqual(resolveDesktopBuildIconAssets("0.0.17-nightly.20260413.42"), {
      macIconPng: BRAND_ASSET_PATHS.nightlyMacIconPng,
      linuxIconPng: BRAND_ASSET_PATHS.nightlyLinuxIconPng,
      windowsIconIco: BRAND_ASSET_PATHS.nightlyWindowsIconIco,
    });
  });

  it("stages managed runtimes only for Windows NSIS installers", () => {
    assert.equal(shouldStageWindowsManagedRuntime("win", "nsis"), true);
    assert.equal(shouldStageWindowsManagedRuntime("win", "nsis-web"), true);
    assert.equal(shouldStageWindowsManagedRuntime("win", "portable"), false);
    assert.equal(shouldStageWindowsManagedRuntime("mac", "dmg"), false);
    assert.equal(shouldStageWindowsManagedRuntime("linux", "AppImage"), false);
  });

  it("materializes catalog protocols before embedding the desktop package manifest", () => {
    assert.deepStrictEqual(
      resolveDesktopRuntimeDependencies(
        {
          effect: "catalog:",
          "@effect/platform-node": "catalog:",
          "node-pty": "^1.1.0",
        },
        {
          effect: "4.0.0-beta.59",
          "@effect/platform-node": "4.0.0-beta.59",
        },
      ),
      {
        effect: "4.0.0-beta.59",
        "@effect/platform-node": "4.0.0-beta.59",
        "node-pty": "^1.1.0",
      },
    );
  });

  it("requires a Windows NSIS exe artifact instead of accepting intermediate files", () => {
    assert.equal(
      desktopArtifactListSatisfiesTarget("win", "nsis", [
        "release/builder-debug.yml",
        "release/cafe-code-0.0.51-x64.nsis.7z",
      ]),
      false,
    );
    assert.equal(
      desktopArtifactListSatisfiesTarget("win", "nsis", [
        "release/Cafe-Code-0.0.51-x64.exe",
        "release/cafe-code-0.0.51-x64.nsis.7z",
      ]),
      true,
    );
    assert.equal(desktopArtifactListSatisfiesTarget("mac", "dmg", ["release/Cafe.dmg"]), true);
  });

  it("configures Debian package identity and metadata explicitly", () => {
    assert.deepStrictEqual(resolveLinuxDesktopBuildConfig("deb"), {
      linux: {
        target: ["deb"],
        executableName: "cafe-code",
        icon: "icon.png",
        category: "Development",
        synopsis: "Desktop GUI for coding agents",
        description:
          "Club Code is a desktop GUI for coding agents such as Codex, Claude, and OpenCode.",
        maintainer: "CafeAI <116491182+cafeai@users.noreply.github.com>",
        vendor: "CafeAI",
        desktop: {
          entry: {
            StartupWMClass: "cafe-code",
          },
        },
      },
      deb: {
        packageName: "cafe-code",
        packageCategory: "devel",
        priority: "optional",
        depends: [
          "libgtk-3-0",
          "libnotify4",
          "libnss3",
          "libxss1",
          "libxtst6",
          "xdg-utils",
          "libatspi2.0-0",
          "libuuid1",
          "libsecret-1-0",
          "libgbm1",
          "openssl",
          "libasound2t64 | libasound2",
        ],
        recommends: [],
      },
    });
  });

  it.effect("emits the macOS camera purpose string into packaged app metadata", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(resolveMacDesktopBuildConfig("dmg", true), {
        mac: {
          target: ["dmg", "zip"],
          icon: "icon.icns",
          category: "public.app-category.developer-tools",
          extendInfo: {
            NSMicrophoneUsageDescription:
              "Club Code uses your microphone only when you start an experimental Codex voice session.",
            NSCameraUsageDescription:
              "Club Code uses your camera only when you choose to capture a photo for a chat prompt.",
          },
          hardenedRuntime: true,
          entitlements: "apps/desktop/resources/entitlements.mac.plist",
          entitlementsInherit: "apps/desktop/resources/entitlements.mac.inherit.plist",
          entitlementsLoginHelper: "apps/desktop/resources/entitlements.mac.inherit.plist",
        },
      });

      assert.deepStrictEqual(resolveMacDesktopBuildConfig("zip", false), {
        mac: {
          target: ["zip"],
          icon: "icon.icns",
          category: "public.app-category.developer-tools",
          extendInfo: {
            NSMicrophoneUsageDescription:
              "Club Code uses your microphone only when you start an experimental Codex voice session.",
            NSCameraUsageDescription:
              "Club Code uses your camera only when you choose to capture a photo for a chat prompt.",
          },
          identity: null,
          hardenedRuntime: false,
        },
      });

      const emittedConfig = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.17",
        true,
        false,
        undefined,
      );
      assert.deepStrictEqual((emittedConfig.mac as { readonly extendInfo: unknown }).extendInfo, {
        NSMicrophoneUsageDescription:
          "Club Code uses your microphone only when you start an experimental Codex voice session.",
        NSCameraUsageDescription:
          "Club Code uses your camera only when you choose to capture a photo for a chat prompt.",
      });
      assert.deepStrictEqual(emittedConfig.mac, resolveMacDesktopBuildConfig("dmg", true).mac);
      const buildResources = (emittedConfig.directories as { readonly buildResources: string })
        .buildResources;
      const mac = emittedConfig.mac as {
        readonly entitlements: string;
        readonly entitlementsInherit: string;
        readonly entitlementsLoginHelper: string;
      };
      for (const entitlementPath of [
        mac.entitlements,
        mac.entitlementsInherit,
        mac.entitlementsLoginHelper,
      ]) {
        assert.equal(entitlementPath.startsWith(`${buildResources}/`), true);
      }
    }),
  );

  it("keeps the signed macOS camera entitlement alongside Electron's helper baseline", () => {
    const requiredEntitlements = [
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-library-validation",
      "com.apple.security.device.camera",
      "com.apple.security.device.audio-input",
    ];
    for (const resourceName of ["entitlements.mac.plist", "entitlements.mac.inherit.plist"]) {
      const contents = readFileSync(
        new URL(`../apps/desktop/resources/${resourceName}`, import.meta.url),
        "utf8",
      );
      const enabledEntitlements = [...contents.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map(
        ([, entitlement]) => entitlement,
      );
      assert.deepStrictEqual(enabledEntitlements, requiredEntitlements);
      assert.equal(contents.includes("<false/>"), false);
      assert.equal(contents.includes("com.apple.security.device.audio-input"), true);
      assert.equal(contents.includes("com.apple.security.device.microphone"), false);
    }
  });

  it("requires a Debian artifact instead of accepting builder metadata alone", () => {
    assert.equal(
      desktopArtifactListSatisfiesTarget("linux", "deb", ["release/builder-debug.yml"]),
      false,
    );
    assert.equal(
      desktopArtifactListSatisfiesTarget("linux", "deb", [
        "release/builder-debug.yml",
        "release/Cafe-Code-0.0.51-amd64.deb",
      ]),
      true,
    );
  });

  it("pins Windows managed Node archives by version, arch, and hash", () => {
    assert.deepStrictEqual(resolveManagedWindowsNodeArchive("x64"), {
      arch: "x64",
      fileName: `node-v${MANAGED_WINDOWS_NODE_VERSION}-win-x64.zip`,
      sourceDirectoryName: `node-v${MANAGED_WINDOWS_NODE_VERSION}-win-x64`,
      sha256: "fba577c4bb87df04d54dd87bbdaa5a2272f1f99a2acbf9152e1a91b8b5f0b279",
      url: `https://nodejs.org/dist/v${MANAGED_WINDOWS_NODE_VERSION}/node-v${MANAGED_WINDOWS_NODE_VERSION}-win-x64.zip`,
    });
    assert.deepStrictEqual(resolveManagedWindowsNodeArchive("arm64"), {
      arch: "arm64",
      fileName: `node-v${MANAGED_WINDOWS_NODE_VERSION}-win-arm64.zip`,
      sourceDirectoryName: `node-v${MANAGED_WINDOWS_NODE_VERSION}-win-arm64`,
      sha256: "0cd29eeb64f3c649db2c4c868779ca277f5a4c49e26c69e5928d01fe0ae06da8",
      url: `https://nodejs.org/dist/v${MANAGED_WINDOWS_NODE_VERSION}/node-v${MANAGED_WINDOWS_NODE_VERSION}-win-arm64.zip`,
    });
    assert.equal(resolveManagedWindowsNodeArchive("universal"), null);
  });

  it("builds a non-interactive Windows archive command with literal paths and its own module environment", () => {
    const command = makeWindowsArchiveExtractionCommand(
      "archive [fixture]'s.zip",
      "target's folder",
      false,
      {
        PSModulePath: "foreign modules",
        psMODULEpath: "other foreign modules",
        Path: "retained executable path",
      },
    );

    assert.equal(command.command, "powershell.exe");
    assert.deepStrictEqual(command.args, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      "$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath 'archive [fixture]''s.zip' -DestinationPath 'target''s folder' -Force",
    ]);
    assert.deepStrictEqual(command.options.env, { Path: "retained executable path" });
    assert.equal(command.options.extendEnv, false);
    assert.equal(command.options.shell, false);
    assert.equal(command.options.stdin, "ignore");
  });

  it.effect.skipIf(process.platform !== "win32")(
    "extracts a fresh managed archive with an inherited foreign module path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "managed-archive-fixture-" });
        const foreignModules = path.join(root, "foreign-modules");
        const foreignArchiveModule = path.join(foreignModules, "Microsoft.PowerShell.Archive");
        yield* fs.makeDirectory(foreignArchiveModule, { recursive: true });
        yield* fs.writeFileString(
          path.join(foreignArchiveModule, "Microsoft.PowerShell.Archive.psm1"),
          "function Expand-Archive { throw 'Unexpected foreign Archive module' }",
        );
        vi.stubEnv("PSModulePath", foreignModules);

        const archive = path.join(root, "archive [fixture]'s.zip");
        const destination = path.join(root, "fresh output's folder");
        // ZIP containing probe.txt with the content asserted below.
        yield* fs.writeFile(
          archive,
          Buffer.from(
            "UEsDBBQAAAAAAAAAIQBTGAFqGAAAABgAAAAJAAAAcHJvYmUudHh0bWFuYWdlZCBhcmNoaXZlIGZpeHR1cmUKUEsBAhQAFAAAAAAAAAAhAFMYAWoYAAAAGAAAAAkAAAAAAAAAAAAAAIABAAAAAHByb2JlLnR4dFBLBQYAAAAAAQABADcAAAA/AAAAAAA=",
            "base64",
          ),
        );
        const command = makeWindowsArchiveExtractionCommand(archive, destination, false);
        const exitCode = yield* TestClock.withLive(
          spawner.exitCode(command).pipe(Effect.timeout("60 seconds")),
        );
        assert.equal(exitCode, 0);
        assert.equal(
          yield* fs.readFileString(path.join(destination, "probe.txt")),
          "managed archive fixture\n",
        );
      }),
    90_000,
  );

  it("falls back to the default mock update port when the configured port is blank", () => {
    assert.equal(resolveMockUpdateServerUrl(undefined), "http://localhost:3000");
    assert.equal(resolveMockUpdateServerUrl(4123), "http://localhost:4123");
  });

  it.effect("normalizes mock update server ports from env-style strings", () =>
    Effect.gen(function* () {
      assert.equal(yield* resolveMockUpdateServerPort(undefined), undefined);
      assert.equal(yield* resolveMockUpdateServerPort(""), undefined);
      assert.equal(yield* resolveMockUpdateServerPort("   "), undefined);
      assert.equal(yield* resolveMockUpdateServerPort("4123"), 4123);
    }),
  );

  it.effect("rejects non-numeric or out-of-range mock update ports", () =>
    Effect.gen(function* () {
      const invalidPorts = ["abc", "12.5", "0", "65536"];
      for (const port of invalidPorts) {
        const exit = yield* Effect.exit(resolveMockUpdateServerPort(port));
        assert.equal(exit._tag, "Failure");
      }
    }),
  );

  it.effect("preserves explicit false boolean flags over true env defaults", () =>
    Effect.gen(function* () {
      const resolved = yield* resolveBuildOptions({
        platform: Option.some("mac"),
        target: Option.none(),
        arch: Option.some("arm64"),
        buildVersion: Option.none(),
        outputDir: Option.some("release-test"),
        skipBuild: Option.some(false),
        keepStage: Option.some(false),
        signed: Option.some(false),
        verbose: Option.some(false),
        mockUpdates: Option.some(false),
        mockUpdateServerPort: Option.none(),
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                CAFE_CODE_DESKTOP_SKIP_BUILD: "true",
                CAFE_CODE_DESKTOP_KEEP_STAGE: "true",
                CAFE_CODE_DESKTOP_SIGNED: "true",
                CAFE_CODE_DESKTOP_VERBOSE: "true",
                CAFE_CODE_DESKTOP_MOCK_UPDATES: "true",
              },
            }),
          ),
        ),
      );

      assert.equal(resolved.skipBuild, false);
      assert.equal(resolved.keepStage, false);
      assert.equal(resolved.signed, false);
      assert.equal(resolved.verbose, false);
      assert.equal(resolved.mockUpdates, false);
    }),
  );
});
