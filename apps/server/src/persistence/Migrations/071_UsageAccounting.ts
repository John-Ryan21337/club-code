import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep a compact checkpoint for each app-minted counter epoch. Retention
  // makes delayed replay safe even after both the runtime and server restart.
  yield* sql`
    CREATE TABLE usage_accounting_checkpoints (
      provider_driver TEXT NOT NULL,
      scope_id TEXT NOT NULL CHECK(length(scope_id) = 36),
      revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
      gap_through INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT NOT NULL CHECK(length(snapshot_json) <= 131072),
      PRIMARY KEY (provider_driver, scope_id)
    ) STRICT
  `;

  // Independent of the historical usage tables, which do not have enough
  // information to backfill this ledger. Public rows carry no scope IDs.
  yield* sql`
    CREATE TABLE usage_accounting_days (
      day TEXT NOT NULL,
      provider_driver TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('primary', 'child')),
      model TEXT NOT NULL,
      model_json TEXT NOT NULL CHECK(length(model_json) <= 2048),
      PRIMARY KEY (day, provider_driver, role, model)
    ) STRICT
  `;

  // Bound sums across days and models without scanning the ledger on writes.
  yield* sql`
    CREATE TABLE usage_accounting_capacity (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      processed_tokens INTEGER NOT NULL CHECK(processed_tokens BETWEEN 0 AND 9007199254740991)
    ) STRICT
  `;
  yield* sql`INSERT INTO usage_accounting_capacity (id, processed_tokens) VALUES (1, 0)`;
});
