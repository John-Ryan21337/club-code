import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Existing turns keep their current state. Only exact terminal repair sets this marker.
  yield* sql`ALTER TABLE projection_turns ADD COLUMN terminal_reconciled INTEGER NOT NULL DEFAULT 0`;
});
