import { afterEach, describe, expect, it, vi } from "vitest";

import {
  acceptRemotePilotOffer,
  createRemotePilotKey,
  createRemotePilotOffer,
  type RemotePilotRelay,
} from "./relay";
import { createRemotePilotPeerConfiguration } from "./relayConfiguration";

const relays: RemotePilotRelay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.close();
  vi.restoreAllMocks();
});

async function livePair() {
  let hostAuthorized = true;
  const onHostMessage = vi.fn();
  const onGuestMessage = vi.fn();
  const host = await createRemotePilotOffer({
    isAuthorized: () => hostAuthorized,
    onMessage: onHostMessage,
  });
  relays.push(host.relay);
  const guest = await acceptRemotePilotOffer(host.offer, {
    isAuthorized: () => true,
    onMessage: onGuestMessage,
  });
  relays.push(guest.relay);
  expect(guest.offerDigest).toBe(host.offerDigest);
  expect(host.offerDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(await host.relay.acceptAnswer(guest.answer)).toBe(guest.answerDigest);
  expect(guest.answerDigest).toMatch(/^[0-9a-f]{64}$/);
  const code = host.relay.verificationCode;
  if (!code) throw new Error("Missing verification code.");
  return {
    host,
    guest,
    code,
    onHostMessage,
    onGuestMessage,
    revokeHost: () => (hostAuthorized = false),
  };
}

describe("remote pilot on real browser peers", () => {
  it("accepts the TLS relay configuration and canonical candidate without gathering", () => {
    const peer = new RTCPeerConnection(
      createRemotePilotPeerConfiguration({
        mode: "turn",
        turn: { host: "turn.invalid", port: "5349", username: "temporary", password: "synthetic" },
      }),
    );
    try {
      expect(peer.getConfiguration().iceTransportPolicy).toBe("relay");
      expect(peer.getConfiguration().iceServers?.map(({ urls }) => urls)).toEqual([
        ["turns:turn.invalid:5349?transport=tcp"],
      ]);
      expect(peer.iceGatheringState).toBe("new");
      const candidate = new RTCIceCandidate({
        candidate: "candidate:123 1 udp 100 203.0.113.2 54321 typ relay",
        sdpMid: "0",
        sdpMLineIndex: 0,
      });
      expect(candidate.type).toBe("relay");
      expect(candidate.relatedAddress).toBeNull();
      peer.setConfiguration({
        iceServers: [],
        iceTransportPolicy: "relay",
        iceCandidatePoolSize: 0,
        bundlePolicy: "max-bundle",
      });
      expect(peer.getConfiguration().iceServers).toEqual([]);
      expect(peer.iceGatheringState).toBe("new");
    } finally {
      peer.close();
    }
  });

  it("verifies both sides, delivers scoped messages, and retires a replayed frame", async () => {
    const addCandidate = vi.spyOn(RTCPeerConnection.prototype, "addIceCandidate");
    const send = vi.spyOn(RTCDataChannel.prototype, "send");
    const { host, guest, code, onHostMessage, onGuestMessage } = await livePair();
    expect(addCandidate).not.toHaveBeenCalled();
    expect(guest.relay.verificationCode).toBe(code);
    await expect(host.relay.acceptAnswer(guest.answer)).rejects.toThrow("cannot accept");
    await expect(
      acceptRemotePilotOffer(host.offer, { isAuthorized: () => true, onMessage: vi.fn() }),
    ).rejects.toThrow("already been used");

    const turnKey = createRemotePilotKey();
    const status = { type: "status", phase: "running", canRequestStop: true, turnKey } as const;
    const request = { type: "request-stop", requestId: createRemotePilotKey(), turnKey } as const;
    expect(guest.relay.confirmPairing("wrong code")).toBe(false);
    expect(host.relay.confirmPairing(code)).toBe(true);
    expect(host.relay.send(status)).toBe(false);
    expect(guest.relay.send(request)).toBe(false);
    expect(onHostMessage).not.toHaveBeenCalled();
    expect(onGuestMessage).not.toHaveBeenCalled();
    expect(guest.relay.confirmPairing(code)).toBe(true);
    await expect
      .poll(() => [host.relay.state, guest.relay.state], { timeout: 8_000 })
      .toEqual(["connected", "connected"]);
    expect(host.relay.verificationCode).toBeNull();
    expect(host.relay.send(request)).toBe(false);
    expect(guest.relay.send(status)).toBe(false);
    expect(host.relay.send(status)).toBe(true);
    await expect.poll(() => onGuestMessage.mock.calls).toEqual([[status]]);
    expect(guest.relay.send(request)).toBe(true);
    await expect.poll(() => onHostMessage.mock.calls).toEqual([[request]]);

    const index = send.mock.calls.findIndex(
      ([input]: [unknown]) => typeof input === "string" && input.includes(request.requestId),
    );
    const channel = send.mock.contexts[index] as RTCDataChannel;
    const serialized = send.mock.calls[index]?.[0] as unknown;
    if (typeof serialized !== "string") throw new Error("Missing serialized frame.");
    channel.send(serialized);
    await expect.poll(() => host.relay.state, { timeout: 8_000 }).toBe("closed");
    expect(onHostMessage.mock.calls).toEqual([[request]]);
    expect(host.relay.send(status)).toBe(false);
    await expect.poll(() => guest.relay.state, { timeout: 12_000 }).toBe("closed");
  });

  it("closes on lost Club authorization and pairs again with a fresh invitation", async () => {
    const first = await livePair();
    for (const { relay } of [first.host, first.guest])
      expect(relay.confirmPairing(first.code)).toBe(true);
    await expect.poll(() => first.host.relay.state, { timeout: 8_000 }).toBe("connected");
    first.revokeHost();
    await expect.poll(() => first.host.relay.state, { timeout: 3_000 }).toBe("closed");
    await expect.poll(() => first.guest.relay.state, { timeout: 12_000 }).toBe("closed");

    const second = await livePair();
    expect(second.code).not.toBe(first.code);
    expect(second.host.relay.confirmPairing(first.code)).toBe(false);
    for (const { relay } of [second.host, second.guest])
      expect(relay.confirmPairing(second.code)).toBe(true);
    await expect.poll(() => second.guest.relay.state, { timeout: 8_000 }).toBe("connected");
    second.host.relay.close();
    expect(second.host.relay.state).toBe("closed");
    await expect.poll(() => second.guest.relay.state, { timeout: 12_000 }).toBe("closed");
  });
});
