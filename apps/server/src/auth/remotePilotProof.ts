import type { AuthSessionId } from "@cafecode/contracts/auth";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";

import { AuthSessionRepository } from "../persistence/Services/AuthSessions.ts";
import { ServerAuth } from "./Services/ServerAuth.ts";

const INVITE_LIMIT = 64;
const INVITE_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 60 * 60_000;
const VIEWER_LEASE_MS = 15_000;
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const OfferOperation = Schema.Struct({
  action: Schema.Literals(["open", "close"]),
  offerDigest: Digest,
});
const AnswerOperation = Schema.Struct({
  action: Schema.Literals(["claim", "renew", "check"]),
  offerDigest: Digest,
  answerDigest: Digest,
});
const Operation = Schema.Union([OfferOperation, AnswerOperation]);

interface Claim {
  readonly viewer: AuthSessionId;
  readonly answerDigest: string;
  freshUntil: number;
}

interface Invite {
  readonly owner: AuthSessionId;
  readonly claimBefore: number;
  readonly expiresAt: number;
  checked: boolean;
  closed: boolean;
  claim?: Claim;
}

function respond(status: number) {
  return HttpServerResponse.empty({ status, headers: { "cache-control": "no-store" } });
}

function inviteIsLive(invite: Invite, now: number) {
  return (
    !invite.closed &&
    invite.expiresAt > now &&
    (invite.checked || invite.claimBefore > now) &&
    (!invite.claim || invite.claim.freshUntil > now)
  );
}

const browserSessionIsLive = Effect.fnUntraced(function* (sessionId: AuthSessionId) {
  const repository = yield* AuthSessionRepository;
  const session = yield* repository
    .getById({ sessionId })
    .pipe(Effect.catch(() => Effect.succeed(Option.none())));
  return (
    Option.isSome(session) &&
    session.value.method === "browser-session-cookie" &&
    session.value.revokedAt === null &&
    DateTime.toEpochMillis(session.value.expiresAt) > Date.now()
  );
});

export const remotePilotProofRouteLayer = Layer.unwrap(
  Effect.sync(() => {
    // One registry per server. Only authenticated POST bodies carry digests.
    // Retaining session IDs here lets the host check the exact viewer's revocation.
    const invites = new Map<string, Invite>();

    return HttpRouter.add(
      "POST",
      "/api/auth/remote-pilot",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        // Fetch Metadata is supplied by the browser. Restrict cookie-backed
        // proofs to same-origin pages, including behind the HTTPS proxy.
        if (
          request.headers["sec-fetch-site"] !== "same-origin" ||
          !request.headers.origin ||
          request.headers.origin === "null" ||
          request.headers.authorization !== undefined
        ) {
          return respond(403);
        }
        if (request.headers["content-type"] !== "application/json") return respond(415);

        const auth = yield* ServerAuth;
        const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
        if (
          Option.isNone(session) ||
          session.value.method !== "browser-session-cookie" ||
          !session.value.expiresAt
        ) {
          return respond(401);
        }
        const descriptor = yield* auth.getDescriptor();
        if (descriptor.policy === "unsafe-no-auth") return respond(403);

        const operation = yield* HttpServerRequest.schemaBodyJson(Operation, {
          onExcessProperty: "error",
        }).pipe(
          Effect.provideService(HttpServerRequest.MaxBodySize, FileSystem.Size(512)),
          Effect.option,
        );
        if (Option.isNone(operation)) return respond(400);
        const input = operation.value;
        const now = Date.now();
        const sessionId = session.value.sessionId;
        const sessionExpiry = DateTime.toEpochMillis(session.value.expiresAt);
        if (sessionExpiry <= now) return respond(401);

        for (const [digest, invite] of invites) {
          // Keep closed or expired claims until the original offer expires.
          // Even the owner cannot use one transcript to register a new peer.
          if (invite.claimBefore <= now && !inviteIsLive(invite, now)) invites.delete(digest);
        }
        const invite = invites.get(input.offerDigest);
        if (input.action === "open") {
          if (session.value.role !== "owner") return respond(403);
          if (invite) return respond(409);
          if (invites.size >= INVITE_LIMIT) return respond(429);
          invites.set(input.offerDigest, {
            owner: sessionId,
            claimBefore: now + INVITE_TTL_MS,
            expiresAt: Math.min(now + SESSION_TTL_MS, sessionExpiry),
            checked: false,
            closed: false,
          });
          return respond(204);
        }
        if (!invite || !inviteIsLive(invite, now)) return respond(403);

        if (input.action === "close") {
          if (invite.owner !== sessionId && invite.claim?.viewer !== sessionId) return respond(403);
          invite.closed = true;
          delete invite.claim;
          return respond(204);
        }
        if (!("answerDigest" in input)) return respond(400);

        const ownerChecks = input.action === "check";
        const claim = invite.claim;
        if (ownerChecks) {
          if (
            invite.owner !== sessionId ||
            session.value.role !== "owner" ||
            !claim ||
            claim.answerDigest !== input.answerDigest
          )
            return respond(403);
          if (!(yield* browserSessionIsLive(claim.viewer))) return respond(403);
        } else {
          if (
            invite.owner === sessionId ||
            (claim && (claim.viewer !== sessionId || claim.answerDigest !== input.answerDigest)) ||
            (!claim && input.action !== "claim")
          )
            return respond(403);
          if (!(yield* browserSessionIsLive(invite.owner))) return respond(403);
        }

        const checkedAt = Date.now();
        if (
          invites.get(input.offerDigest) !== invite ||
          invite.claim !== claim ||
          !inviteIsLive(invite, checkedAt) ||
          sessionExpiry <= checkedAt
        )
          return respond(403);

        if (ownerChecks) {
          invite.checked = true;
        } else {
          const freshUntil = Math.min(checkedAt + VIEWER_LEASE_MS, sessionExpiry);
          // Never allow a later browser session or another transcript to take over.
          if (claim) {
            claim.freshUntil = freshUntil;
          } else {
            invite.claim = { viewer: sessionId, answerDigest: input.answerDigest, freshUntil };
          }
        }
        return respond(204);
      }),
    );
  }),
);
