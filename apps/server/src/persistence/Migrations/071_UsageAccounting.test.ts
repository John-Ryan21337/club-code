import { ProviderDriverKind } from "@cafecode/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { UsageStatsRepositoryLive } from "../Layers/UsageStats.ts";
import { runMigrations } from "../Migrations.ts";
import { UsageStatsRepository } from "../Services/UsageStats.ts";
import * as TestSqliteClient from "../TestSqliteClient.ts";

it.effect("preserves prior usage and rolls back an interrupted schema migration before retry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const usage = yield* UsageStatsRepository;
    yield* runMigrations({ toMigrationInclusive: 70 });

    const legacyDay = { day: "2026-12-10", generatingMs: 67, outputTokens: 89, userMessages: 3 };
    const legacyModel = {
      day: legacyDay.day,
      provider: ProviderDriverKind.make("codex"),
      model: "sol",
      outputTokens: 89,
      cachedInputTokens: 12,
      cacheWriteInputTokens: 5,
      compactedInputTokens: 4,
    };
    yield* usage.flushDeltas({ days: [legacyDay], tokenBreakdowns: [legacyModel] });

    // Fail after the first new CREATE TABLE to exercise transactional DDL.
    yield* sql`CREATE TABLE usage_accounting_days (synthetic_conflict INTEGER)`;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
    assert.deepStrictEqual(
      yield* sql`
      SELECT name FROM sqlite_master WHERE name = 'usage_accounting_checkpoints'
    `,
      [],
    );
    yield* sql`DROP TABLE usage_accounting_days`;

    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 71 }), [
      [71, "UsageAccounting"],
    ]);
    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 71 }), []);
    assert.deepStrictEqual(yield* usage.listDays, [legacyDay]);
    assert.deepStrictEqual(yield* usage.listTokenBreakdownDays, [legacyModel]);
    assert.deepStrictEqual(yield* usage.listAccountingDays(legacyDay.day), []);
  }).pipe(
    Effect.provide(
      UsageStatsRepositoryLive.pipe(Layer.provideMerge(TestSqliteClient.layerMemory())),
    ),
  ),
);
