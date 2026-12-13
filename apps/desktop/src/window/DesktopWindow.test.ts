import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import type * as Electron from "electron";
import { expect, vi } from "vitest";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL } from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { requestTrustedMicrophoneAccess } from "./DesktopCameraPermission.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const mainFrame = {
    origin: "http://127.0.0.1:5733",
    isDestroyed: vi.fn(() => false),
  };
  const session = {
    setDisplayMediaRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
  };
  const webContents = {
    copyImageAt: vi.fn(),
    getURL: vi.fn(() => "http://127.0.0.1:5733/thread/local"),
    isDestroyed: vi.fn(() => false),
    isLoadingMainFrame: vi.fn(() => false),
    on: vi.fn(),
    removeListener: vi.fn(),
    once: vi.fn(),
    openDevTools: vi.fn(),
    replaceMisspelling: vi.fn(),
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    mainFrame,
    session,
  };

  const window = {
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => true),
    loadURL: vi.fn(() => Promise.resolve()),
    maximize: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    once: vi.fn(),
    restore: vi.fn(),
    setBackgroundColor: vi.fn(),
    setOpacity: vi.fn(),
    setTitle: vi.fn(),
    setTitleBarOverlay: vi.fn(),
    show: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    loadURL: window.loadURL,
    maximize: window.maximize,
    on: window.on,
    openDevTools: webContents.openDevTools,
    setOpacity: window.setOpacity,
    setDisplayMediaRequestHandler: session.setDisplayMediaRequestHandler,
    setPermissionCheckHandler: session.setPermissionCheckHandler,
    setPermissionRequestHandler: session.setPermissionRequestHandler,
    webContents,
  };
}

const desktopAssetsLayer = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({
    ico: Option.none<string>(),
    icns: Option.none<string>(),
    png: Option.none<string>(),
  }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssetsShape);

const desktopServerExposureLayer = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 3773,
    httpsPort: undefined,
    bindHost: "127.0.0.1",
    httpBaseUrl: new URL("http://127.0.0.1:3773"),
    httpsBaseUrl: undefined,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setHttpsEnabled: () => Effect.die("unexpected setHttpsEnabled"),
  getAdvertisedEndpoints: Effect.die("unexpected getAdvertisedEndpoints"),
} satisfies DesktopServerExposure.DesktopServerExposureShape);

const electronMenuLayer = Layer.succeed(ElectronMenu.ElectronMenu, {
  setApplicationMenu: () => Effect.void,
  popupTemplate: () => Effect.void,
  showContextMenu: () => Effect.succeed(Option.none()),
} satisfies ElectronMenu.ElectronMenuShape);

const electronShellLayer = Layer.succeed(ElectronShell.ElectronShell, {
  openExternal: () => Effect.succeed(true),
  openPath: () => Effect.succeed(true),
  revealPath: () => Effect.succeed(true),
  copyText: () => Effect.void,
} satisfies ElectronShell.ElectronShellShape);

const electronThemeLayer = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronThemeShape);

const desktopIpcLayer = Layer.succeed(DesktopIpc.DesktopIpc, {
  trustWebContents: () => Effect.void,
  handle: () => Effect.void,
  handleFromSender: () => Effect.void,
  handleSync: () => Effect.void,
} satisfies DesktopIpc.DesktopIpcShape);

const desktopEnvironmentLayer = DesktopEnvironment.layer(environmentInput).pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      DesktopConfig.layerTest({
        CAFE_CODE_DESKTOP_DEV: "true",
        CAFE_CODE_PORT: "3773",
        VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
      }),
    ),
  ),
);

function makeTestLayer(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly createOptions?: Array<Electron.BrowserWindowConstructorOptions>;
}) {
  const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: (options) =>
      Effect.gen(function* () {
        input.createOptions?.push(options);
        yield* Ref.update(input.createCount, (count) => count + 1);
        return input.window;
      }),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow),
    focusedMainOrFirst: Ref.get(input.mainWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(input.window),
  } satisfies ElectronWindow.ElectronWindowShape);

  return DesktopWindow.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        desktopAssetsLayer,
        desktopEnvironmentLayer,
        desktopServerExposureLayer,
        DesktopState.layer,
        electronMenuLayer,
        electronShellLayer,
        electronThemeLayer,
        electronWindowLayer,
        desktopIpcLayer,
        DesktopAppSettings.layerTest(),
      ),
    ),
  );
}

describe("DesktopWindow", () => {
  it("rolls back earlier media handlers when a later installation fails", () => {
    const removeDisplayMediaCapture = vi.fn();
    const cameraFailure = new Error("camera handler installation failed");

    expect(() =>
      DesktopWindow.installDesktopMediaPermissionBoundaries(
        () => removeDisplayMediaCapture,
        () => {
          throw cameraFailure;
        },
      ),
    ).toThrow(cameraFailure);
    expect(removeDisplayMediaCapture).toHaveBeenCalledOnce();
  });

  it("attempts both media-handler removals once even when one throws", () => {
    const removeDisplayMediaCapture = vi.fn();
    const removeCameraPermission = vi.fn(() => {
      throw new Error("camera handler removal failed");
    });
    const remove = DesktopWindow.installDesktopMediaPermissionBoundaries(
      () => removeDisplayMediaCapture,
      () => removeCameraPermission,
    );

    expect(remove).not.toThrow();
    expect(remove).not.toThrow();
    expect(removeCameraPermission).toHaveBeenCalledOnce();
    expect(removeDisplayMediaCapture).toHaveBeenCalledOnce();
  });

  it("enables only platforms with native opacity smoke evidence in packaged builds", () => {
    assert.deepEqual(DesktopWindow.resolveDesktopWindowOpacityCapability("linux", false), {
      supported: false,
      reason: "unsupported-platform",
    });
    assert.deepEqual(DesktopWindow.resolveDesktopWindowOpacityCapability("win32", true), {
      supported: true,
    });
    assert.deepEqual(DesktopWindow.resolveDesktopWindowOpacityCapability("darwin", true), {
      supported: false,
      reason: "release-not-validated",
    });
    assert.deepEqual(DesktopWindow.resolveDesktopWindowOpacityCapability("darwin", false), {
      supported: true,
    });
  });

  it.effect("does not open a development window until the backend is ready", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const createOptions: Array<Electron.BrowserWindowConstructorOptions> = [];
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
        createOptions,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.activate;
        assert.equal(yield* Ref.get(createCount), 0);

        yield* desktopWindow.handleBackendReady;
        assert.equal(yield* Ref.get(createCount), 1);
        assert.equal(createOptions[0]?.show, false);
        assert.equal(createOptions[0]?.minWidth, 840);
        assert.equal(createOptions[0]?.minHeight, 620);
        assert.equal(fakeWindow.maximize.mock.calls.length, 1);
        assert.isTrue(
          fakeWindow.maximize.mock.invocationCallOrder[0]! <
            fakeWindow.loadURL.mock.invocationCallOrder[0]!,
        );
        assert.deepEqual(fakeWindow.loadURL.mock.calls[0], ["http://127.0.0.1:5733/"]);
        assert.equal(fakeWindow.openDevTools.mock.calls.length, 1);
        assert.equal(fakeWindow.setPermissionCheckHandler.mock.calls.length, 1);
        assert.equal(fakeWindow.setPermissionRequestHandler.mock.calls.length, 1);
        assert.isTrue(
          fakeWindow.setPermissionCheckHandler.mock.invocationCallOrder[0]! <
            fakeWindow.loadURL.mock.invocationCallOrder[0]!,
        );
        assert.isTrue(
          fakeWindow.setPermissionRequestHandler.mock.invocationCallOrder[0]! <
            fakeWindow.loadURL.mock.invocationCallOrder[0]!,
        );

        const contents = fakeWindow.window.webContents;
        const audioCheck = () =>
          fakeWindow.setPermissionCheckHandler.mock.calls[0]![0]!(
            contents,
            "media",
            "http://127.0.0.1:5733",
            {
              isMainFrame: true,
              requestingUrl: "http://127.0.0.1:5733/",
              securityOrigin: "http://127.0.0.1:5733",
              mediaType: "audio",
            },
          );
        for (const event of ["blur", "hide"]) {
          assert.isTrue(requestTrustedMicrophoneAccess(contents, contents.mainFrame));
          const listener = fakeWindow.on.mock.calls.find(([name]) => name === event)?.[1];
          assert.isFunction(listener);
          listener?.();
          assert.isFalse(audioCheck());
        }
        const closedListener = fakeWindow.on.mock.calls.find(([event]) => event === "closed")?.[1];
        assert.isFunction(closedListener);
        fakeWindow.webContents.isDestroyed.mockReturnValue(true);
        Object.defineProperty(fakeWindow.window, "webContents", {
          get: () => {
            throw new TypeError("Object has been destroyed");
          },
        });
        closedListener?.();
        assert.equal(fakeWindow.webContents.removeListener.mock.calls.length, 0);
        assert.deepEqual(fakeWindow.setDisplayMediaRequestHandler.mock.lastCall, [null]);
        assert.deepEqual(fakeWindow.setPermissionCheckHandler.mock.lastCall, [null]);
        assert.deepEqual(fakeWindow.setPermissionRequestHandler.mock.lastCall, [null]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps invalidating bootstrap when a closing renderer rejects the send", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.webContents.send.mockImplementationOnce(() => {
        throw new Error("Object has been destroyed");
      });
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make(Option.some(fakeWindow.window));
      const layer = makeTestLayer({ window: fakeWindow.window, createCount, mainWindow });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        yield* desktopWindow.invalidateLocalEnvironmentBootstrap;
        yield* desktopWindow.invalidateLocalEnvironmentBootstrap;
        expect(fakeWindow.webContents.send.mock.calls).toEqual([
          [LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL],
          [LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL],
        ]);
        expect(yield* Ref.get(createCount)).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("applies and remembers supported development window opacity", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const next = yield* desktopWindow.setWindowOpacityPreference({
          enabled: true,
          opacity: 0.75,
        });

        assert.deepEqual(next, {
          supported: true,
          enabled: true,
          opacity: 0.75,
          effectiveOpacity: 0.75,
          reason: null,
        });
        assert.deepEqual(fakeWindow.setOpacity.mock.calls, [[0.75]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("restores opaque settings when native opacity application fails", () =>
    Effect.gen(function* () {
      const fakeWindow = makeFakeBrowserWindow();
      fakeWindow.setOpacity
        .mockImplementationOnce(() => {
          throw new Error("native setOpacity failed");
        })
        .mockImplementation(() => undefined);
      const createCount = yield* Ref.make(0);
      const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
      const layer = makeTestLayer({
        window: fakeWindow.window,
        createCount,
        mainWindow,
      });

      yield* Effect.gen(function* () {
        const desktopWindow = yield* DesktopWindow.DesktopWindow;
        const next = yield* desktopWindow.setWindowOpacityPreference({
          enabled: true,
          opacity: 0.75,
        });

        assert.deepEqual(next, {
          supported: true,
          enabled: false,
          opacity: 1,
          effectiveOpacity: 1,
          reason: "apply-failed",
        });
        assert.deepEqual(fakeWindow.setOpacity.mock.calls, [[0.75], [1]]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
