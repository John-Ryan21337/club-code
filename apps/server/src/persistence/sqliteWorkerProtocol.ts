/** Private messages exchanged by one client and its database worker. */
export const SQLITE_WORKER_PROTOCOL = 1;

export interface SqliteWorkerOptions {
  readonly filename: string;
  readonly readOnly: boolean;
  readonly allowExtension: boolean;
  readonly busyTimeoutMs: number;
  readonly prepareCacheSize: number;
  readonly prepareCacheTTLMillis: number;
}

type SqliteValue = null | number | bigint | string | Uint8Array;
type Binding = SqliteValue | Readonly<Record<string, SqliteValue>>;

export type SqliteWorkerOperation =
  | {
      readonly type: "execute";
      readonly sql: string;
      readonly params: ReadonlyArray<Binding>;
      readonly mode: "rows" | "raw" | "values";
      readonly unprepared: boolean;
      readonly safeIntegers: boolean;
      readonly nowMs: number;
    }
  | { readonly type: "backup"; readonly path: string }
  | { readonly type: "close" };

export type SqliteWorkerRequest = SqliteWorkerOperation & {
  readonly version: typeof SQLITE_WORKER_PROTOCOL;
  readonly id: number;
};

export type SqliteWorkerResult =
  | {
      readonly kind: "rows";
      readonly rows: ReadonlyArray<Record<string, SqliteValue>>;
      readonly nullPrototypes: ReadonlyArray<boolean>;
    }
  | { readonly kind: "values"; readonly rows: ReadonlyArray<ReadonlyArray<SqliteValue>> }
  | {
      readonly kind: "write";
      readonly changes: number | bigint;
      readonly lastInsertRowid: number | bigint;
    };

export type SqliteWorkerReply = (
  | { readonly type: "ready" }
  | { readonly type: "executed"; readonly id: number; readonly result: SqliteWorkerResult }
  | { readonly type: "backedUp"; readonly id: number; readonly pages: number }
  | { readonly type: "closed"; readonly id: number }
  | {
      readonly type: "failure";
      readonly id: number;
      readonly phase: "open" | "prepare" | "execute" | "backup" | "close";
      readonly error: NativeError;
    }
) & { readonly version: typeof SQLITE_WORKER_PROTOCOL };

type NativeError = Partial<
  Record<"message" | "code" | "errcode" | "errno" | "errstr", string | number>
>;

/** Structured cloning an Error alone drops the fields SQLite uses for classification. */
export function encodeNativeError(cause: unknown): NativeError {
  const error: NativeError = {};
  if (cause instanceof Error) {
    for (const key of ["message", "code", "errcode", "errno", "errstr"] as const) {
      const value: unknown = Object.getOwnPropertyDescriptor(cause, key)?.value;
      if (typeof value === "string") error[key] = value.slice(0, 65_536);
      if (typeof value === "number") error[key] = value;
    }
  }
  return error;
}

export function restoreNativeError(data: NativeError): Error {
  const error = new Error(
    typeof data.message === "string" ? data.message : "SQLite operation failed.",
  );
  for (const key of ["code", "errcode", "errno", "errstr"] as const) {
    const value = data[key];
    if (typeof value === "string" || typeof value === "number") {
      Object.defineProperty(error, key, { value, enumerable: true });
    }
  }
  // node:sqlite uses errcode while the Effect classifier looks for errno.
  if (data.errno === undefined && typeof data.errcode === "number") {
    Object.defineProperty(error, "errno", { value: data.errcode, enumerable: true });
  }
  return error;
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;
const viewKeys = ["buffer", "byteOffset", "byteLength"] as const;
const typedArrayGetters = viewKeys.map(
  (key) => Object.getOwnPropertyDescriptor(typedArray, key)!.get!,
);
const dataViewGetters = viewKeys.map(
  (key) => Object.getOwnPropertyDescriptor(DataView.prototype, key)!.get!,
);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)!.get!;

function snapshotValue(value: unknown): SqliteValue {
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "string"
  )
    return value;
  if (!ArrayBuffer.isView(value)) throw new TypeError("Unsupported SQLite bind parameter.");

  // Intrinsic getters preserve view offsets without invoking custom properties.
  // Copy shared-buffer views as well so a queued write owns its admitted bytes.
  const getters =
    Reflect.apply(typedArrayTag, value, []) === undefined ? dataViewGetters : typedArrayGetters;
  const [buffer, offset, length] = getters.map((get) => Reflect.apply(get, value, [])) as [
    ArrayBufferLike,
    number,
    number,
  ];
  return new Uint8Array(new Uint8Array(buffer, offset, length));
}

/** Accept native positional values and the optional first named-parameter record. */
export function snapshotBindings(params: ReadonlyArray<unknown>): ReadonlyArray<Binding> {
  const bindings: Binding[] = [];
  for (let index = 0; index < params.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(params, String(index));
    if (!descriptor || !("value" in descriptor)) throw new TypeError("Invalid SQLite bindings.");
    const value: unknown = descriptor.value;
    if (index === 0 && value !== null && typeof value === "object" && !ArrayBuffer.isView(value)) {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== null && prototype !== Object.prototype) {
        throw new TypeError("Invalid named SQLite bindings.");
      }
      const named: Record<string, SqliteValue> = Object.create(null);
      for (const key of Object.keys(value)) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property || !("value" in property))
          throw new TypeError("Invalid named SQLite binding.");
        named[key] = snapshotValue(property.value);
      }
      bindings.push(named);
    } else {
      bindings.push(snapshotValue(value));
    }
  }
  return bindings;
}
