import { describe, expect, it } from "vitest";

import {
  decodeRemotePilotFrame,
  decodeRemotePilotSdp,
  decodeRemotePilotSignal,
  hashRemotePilotSignal,
  REMOTE_PILOT_FRAME_LIMIT,
  REMOTE_PILOT_INVITE_MS,
  REMOTE_PILOT_SIGNAL_LIMIT,
  remotePilotVerificationCode,
  type Answer,
  type Offer,
} from "./relayProtocol";

const now = 1_000_000;
const id = "ab".repeat(16);
const candidate = "a=candidate:1 1 udp 123 192.168.1.2 4096 typ host network-id 1";
const sdp = [
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "a=mid:0",
  "a=ice-ufrag:local",
  "a=ice-pwd:fakepasswordabcdefghijk",
  `a=fingerprint:sha-256 ${Array.from({ length: 32 }, () => "01").join(":")}`,
  "a=setup:actpass",
  "a=sctp-port:5000",
  candidate,
  "",
].join("\r\n");
const offer: Offer = { v: 1, id, expiresAt: now + REMOTE_PILOT_INVITE_MS, sdp, type: "offer" };

describe("remote pilot wire boundaries", () => {
  it("rejects oversized, expired, and far-future invitations and unknown fields", () => {
    expect(decodeRemotePilotSignal(JSON.stringify(offer), "offer", now)).toEqual(offer);
    for (const badOffer of [
      { ...offer, expiresAt: now },
      { ...offer, expiresAt: now + 2 * REMOTE_PILOT_INVITE_MS },
      { ...offer, authToken: "synthetic" },
      { ...offer, sdp: " ".repeat(REMOTE_PILOT_SIGNAL_LIMIT) },
    ]) {
      expect(() => decodeRemotePilotSignal(JSON.stringify(badOffer), "offer", now)).toThrow();
    }
  });

  it("binds the visible confirmation to both exact descriptions", async () => {
    const answer: Answer = {
      ...offer,
      type: "answer",
      offerDigest: await hashRemotePilotSignal(offer),
    };
    const code = await remotePilotVerificationCode(answer);
    expect(code).toMatch(/^[a-f0-9]{4}(?:-[a-f0-9]{4}){5}$/);
    expect(await remotePilotVerificationCode({ ...answer, sdp: sdp + "changed" })).not.toBe(code);
    expect(await remotePilotVerificationCode({ ...answer, offerDigest: "da".repeat(32) })).not.toBe(
      code,
    );
  });

  it("keeps only checked local UDP host candidates separate from WebRTC's description", () => {
    const remote = decodeRemotePilotSdp({
      ...offer,
      sdp:
        sdp +
        [
          "a=candidate:2 1 udp 123 203.0.113.1 5000 typ host",
          "a=candidate:3 1 UDP 123 010.0.0.1 8000 typ host",
          "a=candidate:6 1 UDP 123 fc::1 8000 typ host",
          "a=candidate:7 1 UDP 123 fd12::1 8000 typ host",
          "a=candidate:4 1 tcp 123 192.168.1.2 5000 typ host tcptype active",
          "a=candidate:5 1 udp 123 192.168.1.1 5000 typ relay",
          "a=remote-candidates:1 192.168.1.1 5000",
        ].join("\r\n"),
    });
    expect(remote.description.sdp).not.toContain("candidate");
    expect(remote.candidates).toEqual([
      {
        candidate: "candidate:1 1 udp 123 192.168.1.2 4096 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
      { candidate: "candidate:7 1 UDP 123 fd12::1 8000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    ]);
    expect(() =>
      decodeRemotePilotSdp({ ...offer, sdp: sdp + "m=audio 9 UDP/TLS/RTP/SAVPF 111" }),
    ).toThrow();
    expect(() => decodeRemotePilotSdp({ ...offer, sdp: sdp.replace(candidate, "") })).toThrow();
  });

  it("denies forgery, replay, unexpected fields, binary data, and oversize frames", () => {
    const frame = {
      v: 1,
      id,
      seq: 2,
      type: "message",
      message: { type: "request-stop", requestId: id, turnKey: id },
    };
    const encoded = JSON.stringify(frame);
    expect(decodeRemotePilotFrame(encoded, id, 2, "guest")).toEqual(frame);
    expect(decodeRemotePilotFrame(encoded, id, 3, "guest")).toBeNull();
    expect(decodeRemotePilotFrame(encoded, id, 2, "host")).toBeNull();
    expect(decodeRemotePilotFrame(encoded, "00".repeat(16), 2, "guest")).toBeNull();
    expect(decodeRemotePilotFrame(new ArrayBuffer(1), id, 2, "guest")).toBeNull();
    expect(
      decodeRemotePilotFrame(encoded.padEnd(REMOTE_PILOT_FRAME_LIMIT + 1, " "), id, 2, "guest"),
    ).toBeNull();
    expect(
      decodeRemotePilotFrame(
        JSON.stringify({ ...frame, message: { ...frame.message, threadId: "synthetic" } }),
        id,
        2,
        "guest",
      ),
    ).toBeNull();
  });
});
