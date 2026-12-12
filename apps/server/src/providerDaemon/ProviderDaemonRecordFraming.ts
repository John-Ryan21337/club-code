// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";

import { ProviderDaemonEventRecord, ProviderRuntimeEvent } from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import {
  ASSISTANT_COMPLETION_MAX_BYTES,
  isProviderAssistantCompletion,
} from "@cafecode/shared/providerRuntimeEventCompaction";
import * as Schema from "effect/Schema";

export const PROVIDER_EVENT_FRAMING_QUERY = "eventFraming";
export const PROVIDER_EVENT_FRAMING_VERSION = "completion-chunks-v1";
const RECORD_ENVELOPE_BYTES = 1024;
const CHUNK_BYTES = 256 * 1024;
const MARKER = '{"eventChunk":';
const DIGEST = /^[a-f0-9]{64}$/;
const INVALID_FRAME = "invalid provider daemon completion frame";

const encodeRecord = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonEventRecord));
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(ProviderDaemonEventRecord));
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(ProviderRuntimeEvent));

export interface EncodedProviderDaemonRecord {
  readonly cursor: number;
  readonly json: string;
  readonly bytes: number;
  readonly chunked: boolean;
}

interface Chunk {
  readonly eventChunk: 1;
  readonly cursor: number;
  readonly totalBytes: number;
  readonly offset: number;
  readonly sha256: string;
  readonly data: string;
}

function classifyRecord(record: ProviderDaemonEventRecord, bytes: number): boolean {
  if (bytes <= PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes) return false;
  const eventBytes = Buffer.byteLength(encodeEvent(record.event));
  if (eventBytes <= PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes) return false;
  if (
    !isProviderAssistantCompletion(record.event) ||
    eventBytes > ASSISTANT_COMPLETION_MAX_BYTES ||
    bytes > ASSISTANT_COMPLETION_MAX_BYTES + RECORD_ENVELOPE_BYTES ||
    !Number.isSafeInteger(record.cursor)
  ) {
    throw new RangeError("provider daemon event record exceeds its canonical byte limit");
  }
  return true;
}

export function allowsProviderDaemonCompletionChunks(url: URL): boolean {
  const values = url.searchParams.getAll(PROVIDER_EVENT_FRAMING_QUERY);
  return values.length === 1 && values[0] === PROVIDER_EVENT_FRAMING_VERSION;
}

export function encodeProviderDaemonRecord(
  record: ProviderDaemonEventRecord,
): EncodedProviderDaemonRecord {
  const json = encodeRecord(record);
  const jsonBytes = Buffer.byteLength(json);
  const chunked = classifyRecord(record, jsonBytes);
  if (!chunked && jsonBytes + 1 > PROVIDER_PIPELINE_POLICY.ndjsonMaxLineBytes) {
    throw new RangeError("provider daemon event record exceeds the NDJSON line limit");
  }
  return { cursor: record.cursor, json, bytes: jsonBytes + 1, chunked };
}

export function* providerDaemonRecordLines(
  record: EncodedProviderDaemonRecord,
  allowChunks: boolean,
): Generator<{ line: string; bytes: number }> {
  if (!record.chunked) {
    yield { line: record.json + "\n", bytes: record.bytes };
    return;
  }
  if (!allowChunks) throw new Error("provider daemon client does not support completion framing");

  const data = Buffer.from(record.json, "utf8");
  const sha256 = createHash("sha256").update(data).digest("hex");
  for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
    const frame: Chunk = {
      eventChunk: 1,
      cursor: record.cursor,
      totalBytes: data.length,
      offset,
      sha256,
      data: data.subarray(offset, offset + CHUNK_BYTES).toString("base64"),
    };
    const line = JSON.stringify(frame) + "\n";
    // All chunk fields are ASCII, so line length is the exact UTF-8 byte count.
    if (line.length > PROVIDER_PIPELINE_POLICY.ndjsonMaxLineBytes) {
      throw new RangeError("provider daemon completion chunk exceeds the NDJSON line limit");
    }
    yield { line, bytes: line.length };
  }
}

function readChunk(line: string): Chunk {
  let frame: Partial<Chunk>;
  try {
    frame = JSON.parse(line);
  } catch {
    throw new Error(INVALID_FRAME);
  }
  if (
    frame === null ||
    typeof frame !== "object" ||
    Object.keys(frame).length !== 6 ||
    frame.eventChunk !== 1 ||
    typeof frame.cursor !== "number" ||
    !Number.isSafeInteger(frame.cursor) ||
    frame.cursor <= 0 ||
    typeof frame.totalBytes !== "number" ||
    !Number.isSafeInteger(frame.totalBytes) ||
    frame.totalBytes <= PROVIDER_PIPELINE_POLICY.canonicalEventMaxBytes ||
    frame.totalBytes > ASSISTANT_COMPLETION_MAX_BYTES + RECORD_ENVELOPE_BYTES ||
    typeof frame.offset !== "number" ||
    !Number.isSafeInteger(frame.offset) ||
    frame.offset < 0 ||
    frame.offset >= frame.totalBytes ||
    frame.offset % CHUNK_BYTES !== 0 ||
    typeof frame.sha256 !== "string" ||
    !DIGEST.test(frame.sha256) ||
    typeof frame.data !== "string"
  ) {
    throw new Error(INVALID_FRAME);
  }
  return frame as Chunk;
}

export function makeProviderDaemonRecordReader(afterCursor: number) {
  let previous = afterCursor;
  let pending: { cursor: number; sha256: string; bytes: Buffer; received: number } | undefined;

  return {
    read(line: string, terminated: boolean): ProviderDaemonEventRecord | undefined {
      if (!line.startsWith(MARKER)) {
        if (pending) throw new Error(INVALID_FRAME);
        const record = decodeRecord(line);
        if (record.cursor <= previous || classifyRecord(record, Buffer.byteLength(line))) {
          throw new Error("invalid provider daemon event record sequence");
        }
        previous = record.cursor;
        return record;
      }
      if (!terminated) throw new Error(INVALID_FRAME);
      const chunk = readChunk(line);
      if (chunk.cursor <= previous) throw new Error(INVALID_FRAME);
      if (pending === undefined) {
        if (chunk.offset !== 0) throw new Error(INVALID_FRAME);
        pending = {
          cursor: chunk.cursor,
          sha256: chunk.sha256,
          bytes: Buffer.alloc(chunk.totalBytes),
          received: 0,
        };
      }
      if (
        pending.cursor !== chunk.cursor ||
        pending.sha256 !== chunk.sha256 ||
        pending.bytes.length !== chunk.totalBytes ||
        pending.received !== chunk.offset
      ) {
        throw new Error(INVALID_FRAME);
      }
      const chunkBytes = Math.min(CHUNK_BYTES, chunk.totalBytes - chunk.offset);
      if (chunk.data.length !== 4 * Math.ceil(chunkBytes / 3)) throw new Error(INVALID_FRAME);
      const decoded = Buffer.from(chunk.data, "base64");
      if (decoded.length !== chunkBytes || decoded.toString("base64") !== chunk.data) {
        throw new Error(INVALID_FRAME);
      }
      decoded.copy(pending.bytes, pending.received);
      pending.received += decoded.length;
      if (pending.received < pending.bytes.length) return undefined;

      const completed = pending;
      pending = undefined;
      if (createHash("sha256").update(completed.bytes).digest("hex") !== completed.sha256) {
        throw new Error(INVALID_FRAME);
      }
      let record: ProviderDaemonEventRecord;
      try {
        const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          completed.bytes,
        );
        record = decodeRecord(json);
        if (record.cursor !== completed.cursor || !classifyRecord(record, completed.bytes.length)) {
          throw new Error(INVALID_FRAME);
        }
      } catch {
        // Parse errors can include provider text. Only report a fixed failure.
        throw new Error(INVALID_FRAME);
      }
      previous = record.cursor;
      return record;
    },
    finish(): void {
      if (pending) throw new Error("incomplete provider daemon completion record");
    },
  };
}
