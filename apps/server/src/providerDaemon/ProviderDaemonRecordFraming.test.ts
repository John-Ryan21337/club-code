// @effect-diagnostics nodeBuiltinImport:off
import { ProviderDaemonEventRecord } from "@cafecode/contracts";
import { PROVIDER_PIPELINE_POLICY } from "@cafecode/shared/providerPipelinePolicy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import * as http from "node:http";
import { expect, it } from "vitest";

import type { ProviderDaemonPersistentEventJournal } from "./EventJournal.ts";
import { handleProviderDaemonEventStream } from "./ProviderDaemonServer.ts";
import {
  allowsProviderDaemonCompletionChunks,
  encodeProviderDaemonRecord,
  makeProviderDaemonRecordReader,
  providerDaemonRecordLines,
} from "./ProviderDaemonRecordFraming.ts";
import { readEventStream } from "./RemoteProviderService.ts";

type EventRecord = ProviderDaemonEventRecord;

const date = "2026-12-12T14:00:00.000Z";
const finalText = "  " + "\u{1f375}\\\n\u672c".repeat(90_000) + " \n";
const deltaText = "  " + '\u{1f331}"\t\u6f22'.repeat(72_000) + " \n";
const decodeRecord = Schema.decodeUnknownSync(ProviderDaemonEventRecord);
const encodeRecord = Schema.encodeSync(Schema.fromJsonString(ProviderDaemonEventRecord));
const records = [
  decodeRecord({
    cursor: 1,
    emittedAt: date,
    event: {
      eventId: "large-assistant-final",
      provider: "codex",
      threadId: "fixture-thread",
      turnId: "fixture-turn",
      itemId: "fixture-item",
      createdAt: date,
      type: "item.completed",
      payload: { itemType: "assistant_message", status: "completed", detail: finalText },
    },
  }),
  decodeRecord({
    cursor: 2,
    emittedAt: date,
    event: {
      eventId: "large-assistant-delta",
      provider: "codex",
      threadId: "second-thread",
      turnId: "second-turn",
      itemId: "second-item",
      createdAt: date,
      type: "content.delta",
      payload: { streamKind: "assistant_text", delta: deltaText },
    },
  }),
  decodeRecord({
    cursor: 3,
    emittedAt: date,
    event: {
      eventId: "next-thread",
      provider: "codex",
      threadId: "second-thread",
      createdAt: date,
      type: "session.started",
      payload: {},
    },
  }),
] as const;

async function withLoopback(
  handle: http.RequestListener,
  check: (endpoint: { httpBaseUrl: string; token: string }) => Promise<void>,
) {
  const server = http.createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Expected a TCP endpoint.");
    await check({
      httpBaseUrl: "http://127.0.0.1:" + address.port,
      token: "provider-daemon-transport-fixture",
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

function journalFixture(events: ReadonlyArray<EventRecord>): ProviderDaemonPersistentEventJournal {
  const eventCursor = events.at(-1)?.cursor ?? 0;
  return {
    publish: () => Effect.die("unexpected publish"),
    replayAfter: () => Effect.die("unexpected replayAfter"),
    replayPageAfter: () => Effect.die("unexpected replayPageAfter"),
    replayPageThrough: (after, through) =>
      Effect.succeed(events.filter((record) => record.cursor > after && record.cursor <= through)),
    subscribe: () => () => undefined,
    subscribeWithReplayBoundary: () =>
      Effect.succeed({ replayBoundaryCursor: eventCursor, unsubscribe: () => undefined }),
    latestCursor: Effect.succeed(eventCursor),
    snapshot: Effect.succeed({
      eventCursor,
      retainedEventCount: events.length,
      oldestCursor: events.at(0)?.cursor ?? null,
      newestCursor: events.at(-1)?.cursor ?? null,
    }),
    startupMaintenance: Effect.void,
  };
}

it("streams large Unicode completions and deltas exactly once across interleaved threads", async () => {
  const done = new AbortController();
  const accepted: EventRecord[] = [];
  await withLoopback(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      expect(allowsProviderDaemonCompletionChunks(url)).toBe(true);
      void handleProviderDaemonEventStream(
        request,
        response,
        journalFixture(records),
        Number(url.searchParams.get("after")),
        Effect.runPromise,
        () => {},
      );
    },
    async (endpoint) => {
      await expect(
        readEventStream(endpoint, {
          readAcceptedCursor: () => accepted.at(-1)?.cursor ?? 0,
          onRecord: async (record) => {
            accepted.push(record);
            if (record.cursor === 3) done.abort();
          },
          signal: AbortSignal.any([done.signal, AbortSignal.timeout(3_000)]),
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    },
  );
  expect(accepted).toEqual(records);
});

const [completion, delta, ordinary] = records;

function completionLines(cursor = 2) {
  return [
    ...providerDaemonRecordLines(encodeProviderDaemonRecord({ ...completion, cursor }), true),
  ].map((frame) => frame.line);
}

it("keeps ordinary bytes and rejects unsupported or ambiguous negotiation", () => {
  const base = "http://localhost/events";
  for (const query of [
    "",
    "?eventFraming=1",
    "?eventFraming=completion-chunks-v1&eventFraming=1",
  ]) {
    expect(allowsProviderDaemonCompletionChunks(new URL(base + query))).toBe(false);
  }
  const chunked = encodeProviderDaemonRecord(completion);
  expect(() => [...providerDaemonRecordLines(chunked, false)]).toThrow(
    "provider daemon client does not support completion framing",
  );
  const normal = encodeRecord(ordinary) + "\n";
  expect([...providerDaemonRecordLines(encodeProviderDaemonRecord(ordinary), false)]).toEqual([
    { line: normal, bytes: Buffer.byteLength(normal) },
  ]);
  const lines = completionLines();
  expect(lines.length).toBeGreaterThan(1);
  expect(
    lines.every((line) => Buffer.byteLength(line) <= PROVIDER_PIPELINE_POLICY.ndjsonMaxLineBytes),
  ).toBe(true);
});

it("limits ordinary events to 256 KiB and assistant completions and text deltas to 1 MiB", () => {
  expect(() =>
    encodeProviderDaemonRecord(
      decodeRecord({
        ...ordinary,
        event: { ...ordinary.event, payload: { message: "a".repeat(257 * 1024) } },
      }),
    ),
  ).toThrow("provider daemon event record exceeds its canonical byte limit");
  expect(() =>
    encodeProviderDaemonRecord(
      decodeRecord({
        ...completion,
        event: {
          ...completion.event,
          payload: { itemType: "assistant_message", detail: "a".repeat(1024 * 1024) },
        },
      }),
    ),
  ).toThrow("provider daemon event record exceeds its canonical byte limit");
  expect(() =>
    encodeProviderDaemonRecord(
      decodeRecord({
        ...delta,
        event: {
          ...delta.event,
          payload: { streamKind: "assistant_text", delta: "a".repeat(1024 * 1024) },
        },
      }),
    ),
  ).toThrow("provider daemon event record exceeds its canonical byte limit");
  expect(() =>
    encodeProviderDaemonRecord(
      decodeRecord({
        ...delta,
        event: { ...delta.event, payload: { streamKind: "command_output", delta: deltaText } },
      }),
    ),
  ).toThrow("provider daemon event record exceeds its canonical byte limit");
});

it("keeps the accepted cursor after missing or damaged frames and recovers on reconnect", async () => {
  const first = { ...ordinary, cursor: 1 };
  const lines = completionLines();
  const corrupt = JSON.parse(lines[0]!);
  corrupt.data = (corrupt.data.startsWith("A") ? "B" : "A") + corrupt.data.slice(1);
  const requested: string[] = [];
  const accepted: EventRecord[] = [];
  await withLoopback(
    (request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      requested.push(url.searchParams.get("after") ?? "");
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      if (requested.length === 1) {
        response.end(encodeRecord(first) + "\n" + lines[0]);
      } else if (requested.length === 2) {
        const complete = lines.join("");
        response.end(complete.slice(0, -1));
      } else if (requested.length === 3) {
        response.end(JSON.stringify(corrupt) + "\n" + lines.slice(1).join(""));
      } else if (requested.length === 4) {
        response.write(lines[0], () => response.destroy());
      } else {
        response.end(lines.join("") + encodeRecord(ordinary) + "\n");
      }
    },
    async (endpoint) => {
      const options = {
        readAcceptedCursor: () => accepted.at(-1)?.cursor ?? 0,
        onRecord: async (record: EventRecord) => {
          accepted.push(record);
        },
        signal: AbortSignal.timeout(5_000),
      };
      for (const message of [
        "incomplete provider daemon completion record",
        "invalid provider daemon completion frame",
        "invalid provider daemon completion frame",
        "provider daemon event stream closed before completion",
      ]) {
        await expect(readEventStream(endpoint, options)).rejects.toThrow(message);
        expect(accepted).toEqual([first]);
      }
      await readEventStream(endpoint, options);
    },
  );
  expect(requested).toEqual(["0", "1", "1", "1", "1"]);
  expect(accepted).toEqual([first, { ...completion, cursor: 2 }, ordinary]);
});

it("rejects cursor discontinuity, interleaving, overflow and invalid UTF-8 with a valid checksum", () => {
  const lines = completionLines();
  const first = lines[0]!;
  const second = JSON.parse(lines[1]!);
  for (const next of [
    first,
    JSON.stringify({ ...second, cursor: second.cursor + 1 }),
    JSON.stringify({ ...second, offset: second.offset + 1 }),
    encodeRecord(ordinary),
  ]) {
    const reader = makeProviderDaemonRecordReader(0);
    expect(reader.read(first, true)).toBeUndefined();
    expect(() => reader.read(next, true)).toThrow("invalid provider daemon completion frame");
  }
  const badLength = JSON.stringify({ ...JSON.parse(first), totalBytes: 88 * 1024 * 1024 });
  expect(() => makeProviderDaemonRecordReader(0).read(badLength, true)).toThrow(
    "invalid provider daemon completion frame",
  );

  const malformed = lines.map((line) => JSON.parse(line));
  const bytes = malformed.map((frame) => Buffer.from(frame.data, "base64"));
  bytes[0]![0] = 0xff;
  const hash = createHash("sha256");
  for (const buffer of bytes) hash.update(buffer);
  const sha256 = hash.digest("hex");
  const invalidUtf8 = malformed.map((frame, index) =>
    JSON.stringify({ ...frame, sha256, data: bytes[index]!.toString("base64") }),
  );
  const reader = makeProviderDaemonRecordReader(0);
  for (const line of invalidUtf8.slice(0, -1)) expect(reader.read(line, true)).toBeUndefined();
  expect(() => reader.read(invalidUtf8.at(-1)!, true)).toThrow(
    "invalid provider daemon completion frame",
  );
});
