import type { DesktopBridge } from "@cafecode/contracts";
import { expect, it, vi } from "vitest";

import * as IpcChannels from "./ipc/channels.ts";

const { exposeInMainWorld, on, sendSync } = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(name: string, bridge: DesktopBridge) => void>(),
  on: vi.fn<(channel: string, listener: () => void) => void>(),
  sendSync: vi.fn(),
}));

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld },
  ipcRenderer: { on, sendSync },
}));

it("caches a successful local bootstrap only until desktop main invalidates it", async () => {
  const initial = {
    label: "Local environment",
    httpBaseUrl: "http://127.0.0.1:3010/",
    wsBaseUrl: "ws://127.0.0.1:3010/",
    bootstrapToken: "test-a",
  };
  const replacement = {
    ...initial,
    httpBaseUrl: "http://127.0.0.1:3011/",
    wsBaseUrl: "ws://127.0.0.1:3011/",
    bootstrapToken: "test-b",
  };
  sendSync.mockReturnValueOnce(null).mockReturnValueOnce(initial).mockReturnValueOnce(replacement);

  await import("./preload.ts");

  const bridge = exposeInMainWorld.mock.calls[0]![1];
  const [channel, invalidate] = on.mock.calls[0]!;
  expect(channel).toBe(IpcChannels.LOCAL_ENVIRONMENT_BOOTSTRAP_CHANGED_CHANNEL);

  expect(bridge.getLocalEnvironmentBootstrap()).toBeNull();
  expect(bridge.getLocalEnvironmentBootstrap()).toEqual(initial);
  expect(bridge.getLocalEnvironmentBootstrap()).toEqual(initial);
  expect(sendSync).toHaveBeenCalledTimes(2);
  expect(sendSync).toHaveBeenLastCalledWith(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAP_CHANNEL);

  invalidate();
  expect(bridge.getLocalEnvironmentBootstrap()).toEqual(replacement);
  expect(bridge.getLocalEnvironmentBootstrap()).toEqual(replacement);
  expect(sendSync).toHaveBeenCalledTimes(3);
});
