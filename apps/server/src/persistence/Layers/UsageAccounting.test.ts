import {
  ProviderDriverKind,
  type UsageAccountingModel,
  type UsageAccountingSnapshot,
} from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { UsageStatsRepository } from "../Services/UsageStats.ts";
import { UsageStatsRepositoryLive } from "./UsageStats.ts";
import { SqlitePersistenceMemory } from "./Sqlite.ts";

const layer = UsageStatsRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory));
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const SCOPE = "46c042ae-ad60-43b8-9f8a-3960884ea60d";
const RESET_SCOPE = "c4bcb8f2-8dd9-4fff-b076-950c01701fea";
const DAY = "2026-12-10";
const NEXT_DAY = "2026-12-11";

function counters(model: string, inputTokens: number): UsageAccountingModel {
  return {
    model,
    inputTokens,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
}

function snapshot(
  models: readonly UsageAccountingModel[],
  revision: number,
  scopeId = SCOPE,
  role?: UsageAccountingSnapshot["role"],
): UsageAccountingSnapshot {
  return {
    scopeId,
    revision,
    ...(role === undefined ? {} : { role }),
    models,
    completeness: "complete",
  };
}

it.effect("records independent daily model and role deltas without double-counting subsets", () =>
  Effect.gen(function* () {
    const ledger = yield* UsageStatsRepository;
    const first = {
      ...counters("sol", 45),
      cachedInputTokens: 20,
      cacheWriteInputTokens: 15,
      cacheWrite5mInputTokens: 10,
      cacheWrite1hInputTokens: 5,
      outputTokens: 12,
      reasoningOutputTokens: 3,
      reportedCostMicrousd: "900719925474099312345",
    };
    const next = {
      ...first,
      inputTokens: 65,
      cachedInputTokens: 26,
      cacheWriteInputTokens: 24,
      cacheWrite5mInputTokens: 15,
      cacheWrite1hInputTokens: 9,
      outputTokens: 23,
      reasoningOutputTokens: 7,
      reportedCostMicrousd: "900719925474099312368",
    };
    const codex = { day: DAY, provider: CODEX, enabled: true };
    yield* ledger.recordAccountingSnapshot({ ...codex, snapshot: snapshot([first], 1) });
    yield* ledger.recordAccountingSnapshot({
      ...codex,
      day: NEXT_DAY,
      snapshot: snapshot([next, counters("astra", 9)], 3, SCOPE, "primary"),
    });
    // Duplicate and out-of-order deliveries cannot move tokens to a new day.
    yield* ledger.recordAccountingSnapshot({ ...codex, snapshot: snapshot([next], 3) });
    yield* ledger.recordAccountingSnapshot({ ...codex, snapshot: snapshot([first], 2) });
    // A reset starts a fresh scope. Another driver can use the same opaque
    // scope ID without replacing Codex's checkpoint.
    const child = counters("sol", 7);
    yield* ledger.recordAccountingSnapshot({
      ...codex,
      snapshot: snapshot([child], 1, RESET_SCOPE, "child"),
    });
    yield* ledger.recordAccountingSnapshot({
      ...codex,
      provider: CLAUDE,
      snapshot: snapshot([counters("sonnet", 8)], 1),
    });

    assert.deepStrictEqual(yield* ledger.listAccountingDays(NEXT_DAY), [
      { day: DAY, provider: CLAUDE, role: "primary", ...counters("sonnet", 8) },
      { day: DAY, provider: CODEX, role: "child", ...child },
      { day: DAY, provider: CODEX, role: "primary", ...first },
      { day: NEXT_DAY, provider: CODEX, role: "primary", ...counters("astra", 9) },
      {
        day: NEXT_DAY,
        provider: CODEX,
        role: "primary",
        ...counters("sol", 20),
        cachedInputTokens: 6,
        cacheWriteInputTokens: 9,
        cacheWrite5mInputTokens: 5,
        cacheWrite1hInputTokens: 4,
        outputTokens: 11,
        reasoningOutputTokens: 4,
        reportedCostMicrousd: "23",
      },
    ]);
    assert.deepStrictEqual(yield* ledger.listDays, []);
    assert.deepStrictEqual(yield* ledger.listTokenBreakdownDays, []);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "rejects regression, category reclassification, and scope role changes without blocking a retry",
  () =>
    Effect.gen(function* () {
      const ledger = yield* UsageStatsRepository;
      const key = { day: DAY, provider: CODEX, enabled: true };
      const initial = { ...counters("sol", 45), cachedInputTokens: 5 };
      yield* ledger.recordAccountingSnapshot({ ...key, snapshot: snapshot([initial], 1) });

      for (const invalid of [
        snapshot([{ ...initial, inputTokens: 40 }], 2),
        snapshot([{ ...initial, inputTokens: 47, cachedInputTokens: 10 }], 2),
        snapshot([], 2),
        snapshot([initial], 2, SCOPE, "child"),
      ]) {
        const result = yield* Effect.exit(
          ledger.recordAccountingSnapshot({ ...key, snapshot: invalid }),
        );
        assert.isTrue(Exit.isFailure(result));
      }
      yield* ledger.recordAccountingSnapshot({
        ...key,
        snapshot: snapshot([{ ...initial, inputTokens: 50, cachedInputTokens: 10 }], 2),
      });
      assert.deepStrictEqual(yield* ledger.listAccountingDays(NEXT_DAY), [
        {
          ...initial,
          day: DAY,
          provider: CODEX,
          role: "primary",
          inputTokens: 50,
          cachedInputTokens: 10,
        },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("rejects a combined model outlier without changing the disabled watermark", () =>
  Effect.gen(function* () {
    const ledger = yield* UsageStatsRepository;
    const input = { day: DAY, provider: CODEX, enabled: false };
    const rejected = yield* ledger
      .recordAccountingSnapshot({
        ...input,
        snapshot: snapshot(
          [
            counters("sol", 600_000_000_000),
            { ...counters("astra", 0), outputTokens: 500_000_000_000 },
          ],
          1,
        ),
      })
      .pipe(
        Effect.catchTag("UsageAccountingObservationRejected", (error) =>
          Effect.succeed(error.reason),
        ),
      );
    assert.strictEqual(rejected, "invalid");

    const valid = counters("sol", 10);
    yield* ledger.recordAccountingSnapshot({
      ...input,
      enabled: true,
      snapshot: snapshot([valid], 2),
    });
    assert.deepStrictEqual(yield* ledger.listAccountingDays(NEXT_DAY), [
      { ...valid, day: DAY, provider: CODEX, role: "primary" },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("rolls back every row and the replay checkpoint if one model write fails", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ledger = yield* UsageStatsRepository;
    yield* sql`
      CREATE TRIGGER reject_blocked_model
      BEFORE INSERT ON usage_accounting_days
      WHEN NEW.model = 'blocked'
      BEGIN
        SELECT RAISE(ABORT, 'synthetic accounting write failure');
      END
    `;

    yield* sql`
      UPDATE usage_accounting_capacity SET processed_tokens = ${Number.MAX_SAFE_INTEGER - 3}
      WHERE id = 1
    `;
    const available = counters("available", 2);
    const blocked = counters("blocked", 1);
    const observation = {
      day: DAY,
      provider: CODEX,
      enabled: true,
      snapshot: snapshot([available, blocked], 1),
    };
    assert.isTrue(Exit.isFailure(yield* Effect.exit(ledger.recordAccountingSnapshot(observation))));
    assert.deepStrictEqual(yield* ledger.listAccountingDays(NEXT_DAY), []);

    yield* sql`DROP TRIGGER reject_blocked_model`;
    // The same revision can consume all capacity now only if the failed
    // transaction rolled back both the checkpoint and the first model.
    yield* ledger.recordAccountingSnapshot(observation);
    assert.deepStrictEqual(yield* ledger.listAccountingDays(NEXT_DAY), [
      { ...available, day: DAY, provider: CODEX, role: "primary" },
      { ...blocked, day: DAY, provider: CODEX, role: "primary" },
    ]);

    // Even though this is an individually valid row for another day/driver,
    // accepting it would make total processed tokens unsafe to aggregate.
    const rejection = yield* ledger
      .recordAccountingSnapshot({
        ...observation,
        day: NEXT_DAY,
        provider: CLAUDE,
        snapshot: snapshot([counters("sonnet", 1)], 1),
      })
      .pipe(
        Effect.catchTag("UsageAccountingObservationRejected", (error) =>
          Effect.succeed(error.reason),
        ),
      );
    assert.strictEqual(rejection, "capacity");
    assert.lengthOf(yield* ledger.listAccountingDays(NEXT_DAY), 2);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads only the last 30 local calendar days through the requested day", () =>
  Effect.gen(function* () {
    const ledger = yield* UsageStatsRepository;
    const days = ["2026-02-28", "2026-03-01", "2026-03-30", "2026-03-31"];
    for (const [index, day] of days.entries()) {
      yield* ledger.recordAccountingSnapshot({
        day,
        provider: CODEX,
        enabled: true,
        snapshot: snapshot([counters("sol", index + 1)], index + 1),
      });
    }
    const rows = yield* ledger.listAccountingDays("2026-03-30");
    assert.deepStrictEqual(
      rows.map((row) => row.day),
      ["2026-03-01", "2026-03-30"],
    );
    const older = yield* ledger.listAccountingDays("2026-02-28");
    assert.deepStrictEqual(
      older.map((row) => row.day),
      ["2026-02-28"],
    );
  }).pipe(Effect.provide(layer)),
);
