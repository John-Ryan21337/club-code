import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Read-only recovery evidence. Never feed this table into provider dispatch.
  yield* sql`CREATE TABLE provider_projection_failures (
    cursor INTEGER PRIMARY KEY,
    owner_key TEXT NOT NULL CHECK(owner_key = 'provider-projection-failure'),
    event_json TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE provider_assistant_projection_cursors (
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL, through_cursor INTEGER NOT NULL,
    PRIMARY KEY(thread_id, message_id)
  )`;
  yield* sql`CREATE INDEX provider_assistant_projection_gc
    ON provider_assistant_projection_cursors(through_cursor)`;
  yield* sql`CREATE TABLE provider_pending_activities (
    ordinal INTEGER PRIMARY KEY,
    command_id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL,
    command_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX provider_pending_activities_thread
    ON provider_pending_activities(thread_id, ordinal)`;
});
