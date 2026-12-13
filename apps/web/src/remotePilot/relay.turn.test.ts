import { afterEach, describe, expect, it, vi } from "vitest";

import { acceptRemotePilotOffer, createRemotePilotOffer } from "./relay";
import {
  createRemotePilotPeerConfiguration,
  type RemotePilotTransport,
} from "./relayConfiguration";

const localTurn = {
  mode: "turn",
  turn: {
    host: "TURN.Example",
    port: "5349",
    username: "fixture-session-user",
    password: "fixture-session-password",
  },
} satisfies RemotePilotTransport;

function fixture({ candidate = true, gather = true } = {}) {
  class Peer extends EventTarget {
    localDescription: RTCSessionDescriptionInit | null = null;
    signalingState = "stable";
    iceGatheringState = gather ? "complete" : "gathering";
    readonly channel = Object.assign(new EventTarget(), {
      close: vi.fn(),
      readyState: "connecting",
    });
    readonly addIceCandidate = vi.fn(async (_: RTCIceCandidateInit) => {});
    readonly setConfiguration = vi.fn();
    readonly setRemoteDescription = vi.fn(async (_: RTCSessionDescriptionInit) => {});

    constructor(readonly configuration: RTCConfiguration) {
      super();
      peers.push(this);
    }

    createDataChannel() {
      return this.channel;
    }

    async createOffer() {
      return this.description("offer");
    }

    async createAnswer() {
      return this.description("answer");
    }

    private description(type: "offer" | "answer"): RTCSessionDescriptionInit {
      return {
        type,
        sdp: [
          "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
          "c=IN IP4 192.168.2.3",
          "a=mid:0",
          "a=ice-ufrag:fixtureufrag",
          "a=ice-pwd:fixtureicepasswordvalue",
          `a=fingerprint:sha-256 ${"ab:".repeat(31)}ab`,
          `a=setup:${type === "offer" ? "actpass" : "active"}`,
          "a=sctp-port:5000",
          "a=candidate:1 1 udp 111 192.168.2.3 6000 typ host",
          candidate
            ? "a=candidate:2 1 udp 111 203.0.113.2 6000 typ relay raddr 192.168.2.3 rport 6000 network-id 1"
            : "",
          "",
        ].join("\r\n"),
      };
    }

    async setLocalDescription(description: RTCSessionDescriptionInit) {
      this.localDescription = description;
    }

    close() {
      this.signalingState = "closed";
    }
  }
  const peers: Peer[] = [];
  // The fixture deliberately never constructs a native peer or opens a socket.
  vi.stubGlobal("RTCPeerConnection", Peer);
  return peers;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("remote pilot TURN configuration", () => {
  it("validates an exact TLS-only server configuration", () => {
    expect(createRemotePilotPeerConfiguration()).toEqual({
      iceServers: [],
      iceCandidatePoolSize: 0,
      bundlePolicy: "max-bundle",
    });
    expect(createRemotePilotPeerConfiguration(localTurn)).toEqual({
      iceServers: [
        {
          urls: "turns:turn.example:5349?transport=tcp",
          username: localTurn.turn.username,
          credential: localTurn.turn.password,
        },
      ],
      iceCandidatePoolSize: 0,
      bundlePolicy: "max-bundle",
      iceTransportPolicy: "relay",
    });
    expect(
      createRemotePilotPeerConfiguration({
        mode: "turn",
        turn: { ...localTurn.turn, host: "[2001:db8::1]" },
      }).iceServers?.[0]?.urls,
    ).toBe("turns:[2001:db8::1]:5349?transport=tcp");
    for (const bad of [
      { host: "turns:turn.example" },
      { host: "name@turn.example" },
      { host: "turn.example:5349" },
      { host: "turn.example/?transport=udp" },
      { host: "turn.example\nother.example" },
      { host: "0177.0.0.1" },
      { host: "turn..example" },
      { port: "0" },
      { port: "65536" },
      { port: "5349?transport=udp" },
      { username: "contains spaces" },
      { password: "a".repeat(257) },
    ]) {
      expect(() =>
        createRemotePilotPeerConfiguration({ mode: "turn", turn: { ...localTurn.turn, ...bad } }),
      ).toThrow("Enter a TURN server host, port, and temporary credentials.");
    }
  });

  it("checks authorization and matching mode before configuring a second peer", async () => {
    const peers = fixture();
    const options = { isAuthorized: () => true, onMessage: vi.fn() };
    await expect(
      createRemotePilotOffer({ ...options, isAuthorized: () => false, transport: localTurn }),
    ).rejects.toThrow("active Club session");
    expect(peers).toHaveLength(0);

    const host = await createRemotePilotOffer({ ...options, transport: localTurn });
    try {
      await expect(acceptRemotePilotOffer(host.offer, options)).rejects.toThrow(
        "Both devices must choose the same connection type.",
      );
      expect(peers).toHaveLength(1);
      const direct = await createRemotePilotOffer(options);
      try {
        await expect(
          acceptRemotePilotOffer(direct.offer, { ...options, transport: localTurn }),
        ).rejects.toThrow("Both devices must choose the same connection type.");
        expect(peers).toHaveLength(2);
        expect(peers[1]?.configuration.iceServers).toEqual([]);
      } finally {
        direct.relay.close();
      }
    } finally {
      host.relay.close();
    }
  });

  it("uses independent local settings, shares only allocations, and clears credentials on revoke", async () => {
    const peers = fixture();
    const signal = new AbortController();
    const options = { isAuthorized: () => true, onMessage: vi.fn(), signal: signal.signal };
    const host = await createRemotePilotOffer({ ...options, transport: localTurn });
    try {
      const guest = await acceptRemotePilotOffer(host.offer, {
        ...options,
        transport: {
          mode: "turn",
          turn: { ...localTurn.turn, host: "guest.example", port: "443" },
        },
      });
      expect(peers[0]?.configuration.iceServers?.[0]?.urls).toBe(
        "turns:turn.example:5349?transport=tcp",
      );
      expect(peers[1]?.configuration.iceServers?.[0]?.urls).toBe(
        "turns:guest.example:443?transport=tcp",
      );
      for (const text of [host.offer, guest.answer]) {
        expect(text).toContain('"mode":"turn"');
        expect(text).toContain("203.0.113.2 6000 typ relay");
        for (const forbidden of [
          "192.168.2.3",
          "typ host",
          "network-id",
          "raddr",
          "rport",
          "turn.example",
          "guest.example",
          localTurn.turn.username,
          localTurn.turn.password,
        ]) {
          expect(text).not.toContain(forbidden);
        }
      }
      expect(guest.offerDigest).toBe(host.offerDigest);
      await expect(
        host.relay.acceptAnswer(guest.answer.replace('"mode":"turn"', '"mode":"direct"')),
      ).rejects.toThrow("Both devices must choose the same connection type.");
      expect(peers[0]?.setRemoteDescription).not.toHaveBeenCalled();
      expect(await host.relay.acceptAnswer(guest.answer)).toBe(guest.answerDigest);
      const code = host.relay.verificationCode ?? "";
      expect(code).toBe(guest.relay.verificationCode);
      expect(peers[1]?.setRemoteDescription.mock.calls[0]?.[0].sdp).not.toContain("candidate");
      expect(peers[1]?.addIceCandidate).not.toHaveBeenCalled();
      expect(guest.relay.confirmPairing(code)).toBe(true);
      await vi.waitFor(() =>
        expect(peers[1]?.addIceCandidate).toHaveBeenCalledWith({
          candidate: "candidate:2 1 udp 111 203.0.113.2 6000 typ relay",
          sdpMid: "0",
          sdpMLineIndex: 0,
        }),
      );
      signal.abort();
      for (const peer of peers) {
        expect(peer.signalingState).toBe("closed");
        expect(peer.setConfiguration).toHaveBeenCalledWith({
          iceServers: [],
          iceCandidatePoolSize: 0,
          bundlePolicy: "max-bundle",
          iceTransportPolicy: "relay",
        });
      }
      expect(host.relay.verificationCode).toBeNull();
      expect(guest.relay.verificationCode).toBeNull();
    } finally {
      signal.abort();
    }
  });

  it("reports unavailable and timed out relays with no direct fallback", async () => {
    const options = { isAuthorized: () => true, onMessage: vi.fn(), transport: localTurn };
    const unavailable = fixture({ candidate: false });
    await expect(createRemotePilotOffer(options)).rejects.toThrow("could not open a TURN relay");
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]?.signalingState).toBe("closed");

    vi.useFakeTimers();
    const waiting = fixture({ gather: false });
    const failure = expect(createRemotePilotOffer(options)).rejects.toThrow(
      "The TURN relay did not respond in time.",
    );
    await vi.advanceTimersByTimeAsync(7_100);
    await failure;
    expect(waiting).toHaveLength(1);
    expect(waiting[0]?.signalingState).toBe("closed");
  });
});
