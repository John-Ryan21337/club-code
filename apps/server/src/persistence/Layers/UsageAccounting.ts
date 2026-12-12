import {
  ProviderDriverKind,
  UsageAccountingModel,
  UsageAccountingSnapshot,
  UsageStatsAccountingDayEntry,
  UsageStatsDayKey,
} from "@cafecode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as SqlSchema from "effect/unstable/sql/SqlSchema";

import {
  isPersistenceError,
  toPersistenceDecodeCauseError,
  toPersistenceSqlError,
} from "../Errors.ts";
import {
  UsageAccountingObservationRejected,
  type UsageStatsRepositoryShape,
} from "../Services/UsageStats.ts";

const modelJson = Schema.fromJsonString(UsageAccountingModel);
const snapshotJson = Schema.fromJsonString(UsageAccountingSnapshot);
const decodeModel = Schema.decodeUnknownSync(UsageAccountingModel);
const decodeModelEffect = Schema.decodeUnknownEffect(UsageAccountingModel);
const decodeSnapshot = Schema.decodeUnknownEffect(UsageAccountingSnapshot);
const decodeSnapshotJson = Schema.decodeUnknownEffect(snapshotJson);
const encodeSnapshotJson = Schema.encodeEffect(snapshotJson);
const decodeDay = Schema.decodeUnknownEffect(UsageStatsDayKey);
const rejectObservation = () => new UsageAccountingObservationRejected({ reason: "invalid" });

// One revision cannot reasonably report more than six years of continuous
// work at 5,000 tokens per second. Keep the lifetime ceiling separate.
const MAX_PROCESSED_TOKENS_PER_OBSERVATION = 1_000_000_000_000;

function optionalDelta(current: number | undefined, previous: number | undefined) {
  if (current === undefined && (previous ?? 0) > 0) {
    throw new Error("Accounting revision dropped a previously reported subset.");
  }
  return current === undefined ? undefined : current - (previous ?? 0);
}

function costDelta(current: string | undefined, previous: string | undefined) {
  if (current === undefined && previous !== undefined) {
    throw new Error("Accounting revision dropped previously reported cost.");
  }
  if (current === undefined) return undefined;
  const delta = BigInt(current) - BigInt(previous ?? "0");
  return String(delta);
}

function deltasFor(
  snapshot: UsageAccountingSnapshot,
  previous: UsageAccountingSnapshot | undefined,
) {
  if (previous && (snapshot.role ?? "primary") !== (previous.role ?? "primary")) {
    throw new Error("Accounting revision changed the role of an existing scope.");
  }
  const priorModels = new Map(previous?.models.map((model) => [model.model, model]));
  const deltas: UsageAccountingModel[] = [];
  for (const model of snapshot.models) {
    const prior = priorModels.get(model.model);
    priorModels.delete(model.model);
    // Check the difference as well as the cumulative snapshot. Monotone input
    // and cache totals alone allow old fresh input to be reclassified as cache.
    const delta = decodeModel({
      model: model.model,
      inputTokens: model.inputTokens - (prior?.inputTokens ?? 0),
      cachedInputTokens: model.cachedInputTokens - (prior?.cachedInputTokens ?? 0),
      cacheWriteInputTokens: model.cacheWriteInputTokens - (prior?.cacheWriteInputTokens ?? 0),
      outputTokens: model.outputTokens - (prior?.outputTokens ?? 0),
      reasoningOutputTokens: model.reasoningOutputTokens - (prior?.reasoningOutputTokens ?? 0),
      cacheWrite5mInputTokens: optionalDelta(
        model.cacheWrite5mInputTokens,
        prior?.cacheWrite5mInputTokens,
      ),
      cacheWrite1hInputTokens: optionalDelta(
        model.cacheWrite1hInputTokens,
        prior?.cacheWrite1hInputTokens,
      ),
      reportedCostMicrousd: costDelta(model.reportedCostMicrousd, prior?.reportedCostMicrousd),
    });
    const reportedNewCost =
      delta.reportedCostMicrousd !== undefined &&
      (delta.reportedCostMicrousd !== "0" || prior?.reportedCostMicrousd === undefined);
    if (delta.inputTokens > 0 || delta.outputTokens > 0 || reportedNewCost) {
      deltas.push(delta);
    }
  }
  if (priorModels.size > 0) {
    throw new Error("Accounting revision omitted a previously reported model.");
  }
  return deltas;
}

function sumOptional(left: number | undefined, right: number | undefined) {
  return left === undefined && right === undefined ? undefined : (left ?? 0) + (right ?? 0);
}

function sumModel(previous: UsageAccountingModel, delta: UsageAccountingModel) {
  const previousCost = previous.reportedCostMicrousd;
  const deltaCost = delta.reportedCostMicrousd;
  return {
    model: delta.model,
    inputTokens: previous.inputTokens + delta.inputTokens,
    cachedInputTokens: previous.cachedInputTokens + delta.cachedInputTokens,
    cacheWriteInputTokens: previous.cacheWriteInputTokens + delta.cacheWriteInputTokens,
    outputTokens: previous.outputTokens + delta.outputTokens,
    reasoningOutputTokens: previous.reasoningOutputTokens + delta.reasoningOutputTokens,
    cacheWrite5mInputTokens: sumOptional(
      previous.cacheWrite5mInputTokens,
      delta.cacheWrite5mInputTokens,
    ),
    cacheWrite1hInputTokens: sumOptional(
      previous.cacheWrite1hInputTokens,
      delta.cacheWrite1hInputTokens,
    ),
    reportedCostMicrousd:
      previousCost === undefined && deltaCost === undefined
        ? undefined
        : String(BigInt(previousCost ?? "0") + BigInt(deltaCost ?? "0")),
  };
}

export function makeUsageAccountingRepository(sql: SqlClient.SqlClient) {
  const rowKey = Schema.Struct({
    day: UsageStatsDayKey,
    provider: ProviderDriverKind,
    role: UsageStatsAccountingDayEntry.fields.role,
    model: UsageAccountingModel.fields.model,
  });

  const listAccountingRows = SqlSchema.findAll({
    Request: Schema.Struct({ today: UsageStatsDayKey }),
    Result: Schema.Struct({
      day: rowKey.fields.day,
      provider: rowKey.fields.provider,
      role: rowKey.fields.role,
      counters: modelJson,
    }),
    execute: ({ today }) => sql`
      SELECT day, provider_driver AS provider, role, model_json AS counters
      FROM usage_accounting_days
      WHERE day BETWEEN date(${today}, '-29 days') AND ${today}
      ORDER BY day, provider_driver, role, model
    `,
  });

  const readModel = SqlSchema.findOneOption({
    Request: rowKey,
    Result: Schema.Struct({ counters: modelJson }),
    execute: (key) => sql`
      SELECT model_json AS counters FROM usage_accounting_days
      WHERE day = ${key.day} AND provider_driver = ${key.provider}
        AND role = ${key.role} AND model = ${key.model}
    `,
  });

  const putModel = SqlSchema.void({
    Request: Schema.Struct({ ...rowKey.fields, counters: modelJson }),
    execute: (row) => sql`
      INSERT INTO usage_accounting_days (day, provider_driver, role, model, model_json)
      VALUES (${row.day}, ${row.provider}, ${row.role}, ${row.model}, ${row.counters})
      ON CONFLICT (day, provider_driver, role, model)
      DO UPDATE SET model_json = excluded.model_json
    `,
  });

  const listAccountingDays: UsageStatsRepositoryShape["listAccountingDays"] = (today) =>
    listAccountingRows({ today }).pipe(
      Effect.map((rows) => rows.map(({ counters, ...key }) => ({ ...key, ...counters }))),
      Effect.mapError(toPersistenceDecodeCauseError("UsageStatsRepository.listAccountingDays")),
    );

  const recordAccountingSnapshot: UsageStatsRepositoryShape["recordAccountingSnapshot"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const snapshot = yield* decodeSnapshot(input.snapshot).pipe(
            Effect.mapError(rejectObservation),
          );
          const day = yield* decodeDay(input.day).pipe(Effect.mapError(rejectObservation));
          const rows = yield* sql<{ revision: number; snapshot_json: string; gap_through: number }>`
        SELECT revision, snapshot_json, gap_through FROM usage_accounting_checkpoints
        WHERE provider_driver = ${input.provider} AND scope_id = ${snapshot.scopeId}
      `;
          const checkpoint = rows[0];
          if (checkpoint && checkpoint.revision >= snapshot.revision) return;
          const previous = checkpoint
            ? yield* decodeSnapshotJson(checkpoint.snapshot_json)
            : undefined;
          const deltas = yield* Effect.try({
            try: () => deltasFor(snapshot, previous),
            catch: rejectObservation,
          });

          const processed = deltas.reduce(
            (total, delta) => total + delta.inputTokens + delta.outputTokens,
            0,
          );
          // Reject an outlier across all models before debiting capacity or
          // allowing it to become the baseline of a disabled observation.
          if (processed > MAX_PROCESSED_TOKENS_PER_OBSERVATION) {
            return yield* Effect.fail(rejectObservation());
          }
          // A genuinely new epoch starts at revision one with no skipped work.
          // Older scopes need one watermark after a gap, even across restarts.
          const gapThrough = Math.max(input.gapThrough ?? 0, checkpoint?.gap_through ?? 0);
          const needsBaseline =
            gapThrough > (checkpoint?.gap_through ?? 0) && snapshot.revision > 1;
          if (input.enabled && !needsBaseline && deltas.length > 0) {
            const capacity = yield* sql<{ id: number }>`
          UPDATE usage_accounting_capacity SET processed_tokens = processed_tokens + ${processed}
          WHERE id = 1 AND processed_tokens <= 9007199254740991 - ${processed}
          RETURNING id
        `;
            if (capacity.length !== 1) {
              const rows = yield* sql`SELECT id FROM usage_accounting_capacity WHERE id = 1`;
              if (rows.length === 0) {
                return yield* Effect.fail(new Error("Accounting capacity row is missing."));
              }
              return yield* Effect.fail(
                new UsageAccountingObservationRejected({ reason: "capacity" }),
              );
            }
            const role = snapshot.role ?? "primary";
            for (const delta of deltas) {
              const key = { day, provider: input.provider, role, model: delta.model };
              const stored = yield* readModel(key);
              const counters =
                stored._tag === "Some"
                  ? yield* decodeModelEffect(sumModel(stored.value.counters, delta)).pipe(
                      Effect.mapError(rejectObservation),
                    )
                  : delta;
              yield* putModel({ ...key, counters });
            }
          }

          // Advance the durable watermark even while collection is disabled. The
          // next accepted revision must only count work after this observation.
          const encoded = yield* encodeSnapshotJson(snapshot);
          yield* sql`
        INSERT INTO usage_accounting_checkpoints (provider_driver, scope_id, revision, snapshot_json, gap_through)
        VALUES (${input.provider}, ${snapshot.scopeId}, ${snapshot.revision}, ${encoded}, ${gapThrough})
        ON CONFLICT (provider_driver, scope_id) DO UPDATE SET
          revision = excluded.revision, snapshot_json = excluded.snapshot_json, gap_through = excluded.gap_through
      `;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause instanceof UsageAccountingObservationRejected || isPersistenceError(cause)
            ? cause
            : Schema.isSchemaError(cause)
              ? toPersistenceDecodeCauseError("UsageStatsRepository.recordAccountingSnapshot")(
                  cause,
                )
              : toPersistenceSqlError("UsageStatsRepository.recordAccountingSnapshot")(cause),
        ),
      );

  return { listAccountingDays, recordAccountingSnapshot };
}
