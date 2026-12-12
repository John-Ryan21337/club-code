import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A plan may remain open while other conversations cross a retention
  // boundary. Preserve its unfinished text privately, never as an actionable plan.
  yield* sql`CREATE TABLE provider_pending_plans (
    plan_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, through_cursor INTEGER NOT NULL,
    markdown TEXT NOT NULL, created_at TEXT NOT NULL
  )`;
});
