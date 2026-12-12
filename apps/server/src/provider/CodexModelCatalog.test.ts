import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { makeCodexNativeCatalogReader, type CodexNativeCatalog } from "./CodexModelCatalog.ts";

const native: CodexNativeCatalog = {
  auth: { status: "authenticated", type: "chatgpt" },
  version: "0.177.3",
  models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
};

it.effect("loads capabilities in each owner and rechecks when credentials change", () =>
  Effect.gen(function* () {
    const revision = yield* Ref.make<string | undefined>("account-a");
    const response = yield* Ref.make<CodexNativeCatalog | undefined>(native);
    const calls = yield* Ref.make(0);
    const fetch = Ref.update(calls, (count) => count + 1).pipe(Effect.andThen(Ref.get(response)));
    const ui = yield* makeCodexNativeCatalogReader(Ref.get(revision), fetch);
    const owner = yield* makeCodexNativeCatalogReader(Ref.get(revision), fetch);
    assert.deepEqual(yield* ui.refresh(true), native);
    assert.equal(yield* owner.getCachedCatalog, undefined);
    assert.deepEqual(yield* owner.refresh(), native);
    assert.deepEqual(yield* owner.refresh(), native);
    assert.equal(yield* Ref.get(calls), 2);

    yield* Ref.set(revision, "account-b");
    yield* Ref.set(response, undefined);
    assert.equal(yield* owner.getCachedCatalog, undefined);
    assert.equal(yield* owner.refresh(), undefined);
    assert.equal(yield* owner.refresh(), undefined);
    assert.equal(yield* Ref.get(calls), 3);
  }),
);

it.effect("keeps the last catalog for status while a refresh failure disables paid dispatch", () =>
  Effect.gen(function* () {
    const response = yield* Ref.make<CodexNativeCatalog | undefined>(native);
    const reader = yield* makeCodexNativeCatalogReader(
      Effect.succeed("account-a"),
      Ref.get(response),
    );
    assert.deepEqual(yield* reader.refresh(), native);
    yield* Ref.set(response, undefined);
    assert.equal(yield* reader.refresh(true), undefined);
    assert.equal(yield* reader.refresh(), undefined);
    assert.deepEqual(yield* reader.getCachedCatalog, native);
  }),
);

it.effect("discards discovery when credential source changes while it is in flight", () =>
  Effect.gen(function* () {
    const revision = yield* Ref.make("account-a");
    const reader = yield* makeCodexNativeCatalogReader(
      Ref.get(revision),
      Ref.set(revision, "account-b").pipe(Effect.as(native)),
    );
    assert.equal(yield* reader.refresh(), undefined);
    assert.equal(yield* reader.getCachedCatalog, undefined);
  }),
);
