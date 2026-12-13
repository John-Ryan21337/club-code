import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { classifySqliteError, SqlError } from "effect/unstable/sql/SqlError";
import { toPersistenceSqlError } from "../persistence/Errors.ts";
import { retryProjectionSql } from "./providerProjectionDelivery.ts";

it("preserves the same write through extended SQLite lock contention", async () => {
  let calls = 0;
  const locked = toPersistenceSqlError("write")(
    new SqlError({ reason: classifySqliteError({ errno: 5 }) }),
  );
  const write = Effect.suspend(() =>
    ++calls <= 7 ? Effect.fail(locked) : Effect.succeed("committed"),
  );
  expect(await Effect.runPromise(retryProjectionSql(write))).toBe("committed");
  expect(calls).toBe(8);
}, 10000);
