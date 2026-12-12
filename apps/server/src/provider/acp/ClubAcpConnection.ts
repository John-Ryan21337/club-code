// @effect-diagnostics nodeBuiltinImport:off globalTimers:off

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, isAbsolute, win32 } from "node:path";

import type { ClubAcpLaunch } from "./ClubAcpProfiles.ts";

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_WRITE_BUFFER_BYTES = 2 * MAX_FRAME_BYTES;
const MAX_STARTUP_STDERR_BYTES = 16 * 1024;
const STDERR_BOUNDARY_BYTES = 256;
const TERMINATION_GRACE_MS = 2_000;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export class ClubAcpConnectionError extends Error {
  readonly rpcCode: number | undefined;

  constructor(message: string, rpcCode?: number) {
    super(message);
    this.rpcCode = rpcCode;
  }
}

export function acpObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

type RpcId = number | string;

function isRpcId(value: unknown): value is RpcId {
  return Number.isSafeInteger(value) || (typeof value === "string" && value.length <= 512);
}

interface PendingRequest {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: ClubAcpConnectionError) => void;
  readonly onResponse: ((result: unknown, error?: ClubAcpConnectionError) => void) | undefined;
}

interface ConnectionHandlers {
  readonly update: (params: unknown) => void;
  readonly permissionDenied: (params: unknown) => void;
  readonly failed: (error: ClubAcpConnectionError) => void;
}

/** ACP v1 stdio uses one UTF-8 JSON-RPC message per line. One reader owns the pipe. */
export class ClubAcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly handlers: ConnectionHandlers;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly frame = Buffer.allocUnsafe(MAX_FRAME_BYTES);
  private frameLength = 0;
  private nextId = 1;
  private startupStderr = Buffer.alloc(0);
  private startupFinished = false;
  private readonly inspectStderr: ClubAcpLaunch["startupStderrIssue"];
  private failure: ClubAcpConnectionError | undefined;
  private termination: Promise<boolean> | undefined;

  constructor(launch: ClubAcpLaunch, cwd: string, handlers: ConnectionHandlers) {
    if (
      !isAbsolute(launch.executable) ||
      !isAbsolute(cwd) ||
      (process.platform === "win32" && !/\.exe$/iu.test(launch.executable))
    ) {
      throw new ClubAcpConnectionError("Choose an absolute path to a native provider executable.");
    }
    this.handlers = handlers;
    this.inspectStderr = launch.startupStderrIssue;
    this.child = spawn(launch.executable, [...launch.args], {
      cwd,
      env: launch.environment,
      detached: process.platform !== "win32",
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", () => resolve());
      // An executable rejected by the OS has no process to reap and emits no exit event.
      this.child.on("error", () => {
        if (this.child.pid === undefined) resolve();
        this.fail("The provider process could not start or communicate over ACP.");
      });
    });
    this.child.once("exit", () => this.fail("The provider process exited."));
    this.child.stdin.on("error", () => this.fail("The provider closed its ACP input."));
    this.child.stdout.on("error", () => this.fail("The provider's ACP output could not be read."));
    this.child.stdout.on("end", () => this.fail("The provider closed its ACP output."));
    this.child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    this.child.stderr.on("error", () =>
      this.fail("The provider's diagnostic pipe could not be read."),
    );
    this.child.stderr.on("data", (chunk: Buffer) => this.receiveStderr(chunk));
  }

  finishStartup(): void {
    if (this.failure) throw this.failure;
    this.startupFinished = true;
    this.startupStderr = this.startupStderr.subarray(-STDERR_BOUNDARY_BYTES);
  }

  request(
    method: string,
    params: object,
    timeoutMs: number,
    onResponse?: PendingRequest["onResponse"],
  ): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail("The provider did not respond before the ACP deadline."),
        timeoutMs,
      );
      this.pending.set(id, { timer, resolve, reject, onResponse });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: object): void {
    this.write({ jsonrpc: "2.0", method, params });
    if (this.failure) throw this.failure;
  }

  close(): Promise<boolean> {
    this.terminate(new ClubAcpConnectionError("The ACP connection was closed."));
    return this.termination ?? Promise.resolve(false);
  }

  whenExited(): Promise<void> {
    return this.exited;
  }

  fail(message: string): void {
    const firstFailure = this.failure === undefined;
    const error = new ClubAcpConnectionError(message);
    this.terminate(error);
    if (firstFailure) this.handlers.failed(error);
  }

  private write(message: object): void {
    if (this.failure) return;
    try {
      const frame = `${JSON.stringify(message)}\n`;
      const bytes = Buffer.byteLength(frame);
      if (
        bytes > MAX_FRAME_BYTES ||
        this.child.stdin.writableLength + bytes > MAX_WRITE_BUFFER_BYTES
      ) {
        this.fail("The provider exceeded the ACP input limit.");
        return;
      }
      this.child.stdin.write(frame, "utf8");
    } catch {
      this.fail("The provider's ACP input could not be written.");
    }
  }

  private receive(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length && !this.failure) {
      const newline = chunk.indexOf(0x0a, start);
      const end = newline === -1 ? chunk.length : newline;
      const length = end - start;
      if (this.frameLength + length > this.frame.length) {
        this.fail("The provider exceeded the ACP output limit.");
        return;
      }
      chunk.copy(this.frame, this.frameLength, start, end);
      this.frameLength += length;
      if (newline === -1) return;
      try {
        const line = utf8.decode(this.frame.subarray(0, this.frameLength));
        this.frameLength = 0;
        this.dispatch(JSON.parse(line));
      } catch {
        this.fail("The provider sent an invalid ACP message.");
      }
      start = end + 1;
    }
  }

  private receiveStderr(chunk: Buffer): void {
    if (this.failure || !this.inspectStderr) return;
    if (!this.startupFinished) {
      if (this.startupStderr.length + chunk.length > MAX_STARTUP_STDERR_BYTES) {
        this.fail("The provider's startup diagnostics exceeded the ACP limit.");
        return;
      }
      this.startupStderr = Buffer.concat([this.startupStderr, chunk]);
      const issue = this.inspectStderr(this.startupStderr.toString("utf8"));
      if (issue) this.fail(issue);
      return;
    }
    // A provider may discover a sandbox failure after the handshake. Keep
    // only a bounded overlap to recognize its fixed warning across pipe reads.
    for (let offset = 0; offset < chunk.length; offset += MAX_STARTUP_STDERR_BYTES) {
      const window = Buffer.concat([
        this.startupStderr,
        chunk.subarray(offset, offset + MAX_STARTUP_STDERR_BYTES),
      ]);
      const issue = this.inspectStderr(window.toString("utf8"));
      if (issue) {
        this.fail(issue);
        return;
      }
      this.startupStderr = window.subarray(-STDERR_BOUNDARY_BYTES);
    }
  }

  private dispatch(value: unknown): void {
    const message = acpObject(value);
    if (!message || message.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC envelope");
    const { id, method, params, result, error } = message;
    if ("method" in message) {
      if (typeof method !== "string" || "result" in message || "error" in message) {
        throw new Error("Invalid JSON-RPC request");
      }
      if (!("id" in message)) {
        if (method === "session/update") this.handlers.update(params);
        return;
      }
      if (!isRpcId(id)) throw new Error("Invalid JSON-RPC request ID");
      if (method === "session/request_permission") {
        this.write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
        this.handlers.permissionDenied(params);
      } else {
        this.write({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not supported" },
        });
      }
      return;
    }
    if (typeof id !== "number" || "result" in message === "error" in message) {
      throw new Error("Invalid JSON-RPC response");
    }
    const pending = this.pending.get(id);
    if (!pending) throw new Error("Unknown JSON-RPC response ID");
    const rpcError = "error" in message ? acpObject(error) : undefined;
    if (
      "error" in message &&
      (!rpcError || typeof rpcError.code !== "number" || !Number.isInteger(rpcError.code))
    ) {
      throw new Error("Invalid JSON-RPC error");
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (rpcError) {
      const failure = new ClubAcpConnectionError(
        "The provider rejected the ACP request.",
        Number(rpcError.code),
      );
      pending.reject(failure);
      pending.onResponse?.(undefined, failure);
    } else {
      pending.resolve(result);
      pending.onResponse?.(result);
    }
  }

  private terminate(error: ClubAcpConnectionError): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.termination = this.terminateChild().catch(() => {
      this.child.unref();
      return false;
    });
  }

  private async terminateChild(): Promise<boolean> {
    const pid = this.child.pid;
    const closed = this.child.exitCode !== null || this.child.signalCode !== null;
    try {
      if (pid && process.platform === "win32") {
        if (!closed) await killWindowsProcessTree(pid);
        if (this.child.exitCode === null && this.child.signalCode === null)
          this.child.kill("SIGKILL");
      } else if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // A concurrent exit can remove the process group first.
          if (!closed) this.child.kill("SIGKILL");
        }
      }
    } finally {
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }
    if (!pid) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = await Promise.race([
      this.exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), TERMINATION_GRACE_MS);
      }),
    ]);
    clearTimeout(timer);
    this.child.unref();
    return stopped;
  }
}

function killWindowsProcessTree(pid: number): Promise<void> {
  const root = process.env.SystemRoot;
  if (!root || !/^[A-Za-z]:[\\/]Windows[\\/]*$/iu.test(root)) return Promise.resolve();
  const executable = win32.join(root, "System32", "taskkill.exe");
  return new Promise<void>((resolve) => {
    const helper = spawn(executable, ["/PID", String(pid), "/T", "/F"], {
      cwd: dirname(executable),
      env: { SystemRoot: root },
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      helper.kill("SIGKILL");
      helper.unref();
      finish();
    }, TERMINATION_GRACE_MS);
    helper.once("error", finish);
    helper.once("exit", finish);
  }).catch(() => undefined);
}
