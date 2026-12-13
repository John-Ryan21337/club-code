import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createServer } from "node:http";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { HttpRouter, HttpServer } from "effect/unstable/http";
import { expect, it, vi } from "vitest";

import { ServerConfig } from "../config.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerAuthLive } from "./Layers/ServerAuth.ts";
import { ServerSecretStoreLive } from "./Layers/ServerSecretStore.ts";
import { SessionCredentialService } from "./Services/SessionCredentialService.ts";
import { remotePilotProofRouteLayer } from "./remotePilotProof.ts";

const offerDigest = "a".repeat(64);
const answerDigest = "b".repeat(64);

function fixture() {
  const auth = ServerAuthLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStoreLive),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "remote-pilot-proof-" })),
  );
  const runtime = ManagedRuntime.make(
    HttpRouter.serve(remotePilotProofRouteLayer, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(auth),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 0 })),
      Layer.provide(NodeServices.layer),
    ),
  );
  const issue = (role: "owner" | "client") =>
    runtime.runPromise(
      Effect.gen(function* () {
        const sessions = yield* SessionCredentialService;
        const session = yield* sessions.issue({ role });
        return {
          cookie: sessions.cookieName + "=" + session.token,
          revoke: () => runtime.runPromise(sessions.revoke(session.sessionId)),
        };
      }),
    );
  return {
    issue,
    async post(
      credential: { cookie: string } | null,
      body: unknown,
      headers: Record<string, string> = {},
    ) {
      const origin = await runtime.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
      return fetch(new URL("/api/auth/remote-pilot", origin), {
        method: "POST",
        headers: {
          origin,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          ...(credential ? { cookie: credential.cookie } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3_000),
      });
    },
    dispose: () => runtime.dispose(),
  };
}

it("requires a browser owner and a fresh matching viewer on the same server", async () => {
  const host = fixture();
  const separate = fixture();
  try {
    const owner = await host.issue("owner");
    const otherOwner = await host.issue("owner");
    const viewer = await host.issue("client");
    const replacement = await host.issue("client");
    const unrelatedViewer = await separate.issue("client");
    const open = { action: "open", offerDigest };
    const claim = { action: "claim", offerDigest, answerDigest };
    const check = { ...claim, action: "check" };
    expect((await host.post(null, open)).status).toBe(401);
    expect((await host.post(viewer, open)).status).toBe(403);
    expect(
      (
        await host.post(owner, open, {
          origin: "http://other.example",
          "sec-fetch-site": "cross-site",
        })
      ).status,
    ).toBe(403);
    expect((await host.post(owner, { ...open, offerDigest: "wrong" })).status).toBe(400);
    expect((await host.post(owner, { ...open, ignored: "private" })).status).toBe(400);

    const opened = await host.post(owner, open);
    expect(opened.status).toBe(204);
    expect(opened.headers.get("cache-control")).toBe("no-store");
    expect(await opened.text()).toBe("");
    expect((await host.post(owner, check)).status).toBe(403);
    expect((await separate.post(unrelatedViewer, claim)).status).toBe(403);
    expect((await host.post(owner, claim)).status).toBe(403);
    expect((await host.post(viewer, claim)).status).toBe(204);
    expect((await host.post(owner, { ...check, answerDigest: "c".repeat(64) })).status).toBe(403);
    expect((await host.post(otherOwner, check)).status).toBe(403);
    expect((await host.post(viewer, check)).status).toBe(403);
    expect((await host.post(replacement, claim)).status).toBe(403);
    expect((await host.post(owner, check)).status).toBe(204);

    expect(await viewer.revoke()).toBe(true);
    expect((await host.post(owner, check)).status).toBe(403);
    expect((await host.post(viewer, { ...claim, action: "renew" })).status).toBe(401);
    expect((await host.post(replacement, claim)).status).toBe(403);
    expect((await host.post(owner, { ...open, action: "close" })).status).toBe(204);
    expect((await host.post(owner, open)).status).toBe(409);
    expect((await host.post(owner, { ...open, offerDigest: "d".repeat(64) })).status).toBe(204);
  } finally {
    await Promise.all([host.dispose(), separate.dispose()]);
  }
});

it("ends viewer authorization when the owner's session is revoked", async () => {
  const host = fixture();
  try {
    const owner = await host.issue("owner");
    const viewer = await host.issue("client");
    const open = { action: "open", offerDigest };
    const claim = { action: "claim", offerDigest, answerDigest };
    const renew = { ...claim, action: "renew" };
    expect((await host.post(owner, open)).status).toBe(204);
    expect((await host.post(viewer, claim)).status).toBe(204);
    expect((await host.post(viewer, renew)).status).toBe(204);
    expect(await owner.revoke()).toBe(true);
    expect((await host.post(viewer, renew)).status).toBe(403);
    expect((await host.post(owner, { ...claim, action: "check" })).status).toBe(401);
  } finally {
    await host.dispose();
  }
});

it("expires an abandoned viewer lease and an unclaimed invitation", async () => {
  const host = fixture();
  const now = Date.now.bind(Date);
  let advanceMs = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + advanceMs);
  try {
    const owner = await host.issue("owner");
    const viewer = await host.issue("client");
    const unusedDigest = "c".repeat(64);
    const claim = { action: "claim", offerDigest, answerDigest };
    expect((await host.post(owner, { action: "open", offerDigest })).status).toBe(204);
    expect((await host.post(owner, { action: "open", offerDigest: unusedDigest })).status).toBe(
      204,
    );
    expect((await host.post(viewer, claim)).status).toBe(204);
    expect((await host.post(owner, { ...claim, action: "check" })).status).toBe(204);

    advanceMs = 15_001;
    expect((await host.post(viewer, { ...claim, action: "renew" })).status).toBe(403);
    expect((await host.post(owner, { ...claim, action: "check" })).status).toBe(403);
    advanceMs = 300_001;
    expect((await host.post(viewer, { ...claim, offerDigest: unusedDigest })).status).toBe(403);
  } finally {
    clock.mockRestore();
    await host.dispose();
  }
});
