import { RemotePilotPairingError, type RemotePilotConnectionMode } from "./relayConfiguration";

export const REMOTE_PILOT_INVITE_MS = 5 * 60_000;
export const REMOTE_PILOT_FRAME_LIMIT = 1_024;
export const REMOTE_PILOT_SIGNAL_LIMIT = 12_288;
const CANDIDATE_LIMIT = 24;
const KEY = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const FINGERPRINT = /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i;

export type RemotePilotMessage =
  | { type: "status"; phase: "running"; canRequestStop: boolean; turnKey: string }
  | { type: "status"; phase: "idle" | "unavailable"; canRequestStop: false }
  | { type: "request-stop"; requestId: string; turnKey: string }
  | { type: "stop-result"; requestId: string; result: "sent" | "declined" | "unavailable" };

export type RemotePilotSide = "host" | "guest";

type SignalBase = {
  v: 2;
  id: string;
  expiresAt: number;
  mode: RemotePilotConnectionMode;
  sdp: string;
};
export type Offer = SignalBase & { type: "offer" };
export type Answer = SignalBase & { type: "answer"; offerDigest: string };
type Signal = Offer | Answer;

export type RemotePilotFrame =
  | { v: 1; id: string; seq: number; type: "confirm" | "close" }
  | { v: 1; id: string; seq: number; type: "message"; message: RemotePilotMessage };

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createRemotePilotKey(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

function parseRecord(input: unknown, limit: number): Record<string, unknown> | null {
  if (typeof input !== "string" || input.length > limit) return null;
  try {
    const parsed: unknown = JSON.parse(input);
    return record(parsed);
  } catch {
    return null;
  }
}

function record(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  return input as Record<string, unknown>;
}

function hasKeys(input: Record<string, unknown>, ...keys: string[]): boolean {
  return (
    Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key))
  );
}

function isKey(input: unknown): input is string {
  return typeof input === "string" && KEY.test(input);
}

export function isRemotePilotMessage(
  input: unknown,
  sender: RemotePilotSide,
): input is RemotePilotMessage {
  const message = record(input);
  if (!message) return false;
  if (sender === "guest") {
    return (
      message.type === "request-stop" &&
      hasKeys(message, "type", "requestId", "turnKey") &&
      isKey(message.requestId) &&
      isKey(message.turnKey)
    );
  }
  if (message.type === "stop-result") {
    return (
      hasKeys(message, "type", "requestId", "result") &&
      isKey(message.requestId) &&
      (message.result === "sent" ||
        message.result === "declined" ||
        message.result === "unavailable")
    );
  }
  if (message.type !== "status") return false;
  if (message.phase === "running") {
    return (
      hasKeys(message, "type", "phase", "canRequestStop", "turnKey") &&
      typeof message.canRequestStop === "boolean" &&
      isKey(message.turnKey)
    );
  }
  return (
    hasKeys(message, "type", "phase", "canRequestStop") &&
    (message.phase === "idle" || message.phase === "unavailable") &&
    message.canRequestStop === false
  );
}

export function decodeRemotePilotFrame(
  input: unknown,
  id: string,
  seq: number,
  sender: RemotePilotSide,
): RemotePilotFrame | null {
  const frame = parseRecord(input, REMOTE_PILOT_FRAME_LIMIT);
  if (!frame || frame.v !== 1 || frame.id !== id || frame.seq !== seq) return null;
  const type = frame.type;
  if ((type === "confirm" || type === "close") && hasKeys(frame, "v", "id", "seq", "type")) {
    return { v: 1, id, seq, type };
  }
  if (
    type === "message" &&
    hasKeys(frame, "v", "id", "seq", "type", "message") &&
    isRemotePilotMessage(frame.message, sender)
  ) {
    return { v: 1, id, seq, type, message: frame.message };
  }
  return null;
}

export function decodeRemotePilotSignal(input: string, type: "offer", now: number): Offer;
export function decodeRemotePilotSignal(input: string, type: "answer", now: number): Answer;
export function decodeRemotePilotSignal(input: string, type: Signal["type"], now: number): Signal {
  const signal = parseRecord(input, REMOTE_PILOT_SIGNAL_LIMIT);
  // A small clock allowance accommodates device skew without allowing long-lived invitations.
  if (
    !signal ||
    signal.type !== type ||
    signal.v !== 2 ||
    !isKey(signal.id) ||
    typeof signal.expiresAt !== "number" ||
    !Number.isSafeInteger(signal.expiresAt) ||
    signal.expiresAt <= now ||
    signal.expiresAt > now + REMOTE_PILOT_INVITE_MS + 30_000 ||
    typeof signal.sdp !== "string" ||
    (signal.mode !== "direct" && signal.mode !== "turn")
  ) {
    throw new Error("The pairing text is invalid or expired.");
  }
  const base: SignalBase = {
    v: 2,
    id: signal.id,
    expiresAt: signal.expiresAt,
    mode: signal.mode,
    sdp: signal.sdp,
  };
  if (type === "offer" && hasKeys(signal, "v", "id", "expiresAt", "mode", "sdp", "type")) {
    return { ...base, type };
  }
  if (
    type === "answer" &&
    hasKeys(signal, "v", "id", "expiresAt", "mode", "sdp", "type", "offerDigest") &&
    typeof signal.offerDigest === "string" &&
    DIGEST.test(signal.offerDigest)
  ) {
    return { ...base, type, offerDigest: signal.offerDigest };
  }
  throw new Error("The pairing text is invalid.");
}

export async function hashRemotePilotSignal(input: Signal): Promise<string> {
  const { v, id, expiresAt, mode, sdp, type } = input;
  const signal = { v, id, expiresAt, mode, sdp, type };
  const transcript =
    input.type === "answer" ? { ...signal, offerDigest: input.offerDigest } : signal;
  return hex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(transcript))),
    ),
  );
}

export async function remotePilotVerificationCode(answer: Answer): Promise<string> {
  // The answer embeds the full offer digest. A short, transcript-bound code
  // gives both operators the same value without exchanging Club credentials.
  const digest = await hashRemotePilotSignal(answer);
  return digest.slice(0, 24).replace(/(.{4})(?=.)/g, "$1-");
}

function isLocalAddress(address: string): boolean {
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.local$/i.test(address)) return true;
  if (/^(?:(?:0|[1-9]\d{0,2})\.){3}(?:0|[1-9]\d{0,2})$/.test(address)) {
    const octets = address.split(".").map(Number);
    if (octets.some((octet) => octet > 255)) return false;
    const [first, second = 0] = octets;
    return (
      first === 10 ||
      first === 127 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254) ||
      (first === 100 && second >= 64 && second <= 127)
    );
  }
  if (!/^[0-9a-f:]+$/i.test(address)) return false;
  try {
    const host = new URL(`http://[${address}]`).hostname;
    return host === "[::1]" || /^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host);
  } catch {
    return false;
  }
}

function normalizeRelayAddress(address: string): string | null {
  // The peer sees the allocation's IP only. Relay candidates never need
  // a DNS lookup or the sender's related address.
  if (/^(?:(?:0|[1-9]\d{0,2})\.){3}(?:0|[1-9]\d{0,2})$/.test(address)) {
    const octets = address.split(".").map(Number);
    const first = octets[0] ?? 0;
    return first > 0 && first < 224 && octets.every((octet) => octet <= 255) ? address : null;
  }
  if (!/^[0-9a-f:]+$/i.test(address)) return null;
  try {
    const normalized = new URL(`https://[${address}]`).hostname.slice(1, -1);
    return normalized !== "::" && !/^ff[0-9a-f]{2}:/.test(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function normalizeCandidate(line: string, mode: RemotePilotConnectionMode): string | null {
  const candidate =
    /^a=candidate:([\w+/-]{1,32}) 1 udp (\d{1,10}) (\S+) (\d{1,5}) typ (host|relay)(?: .*)?$/i.exec(
      line,
    );
  if (!candidate) return null;
  const [, foundation, priority = "", address = "", port = "", type] = candidate;
  if (
    Number(priority) < 1 ||
    Number(priority) > 0xffff_ffff ||
    Number(port) < 1024 ||
    Number(port) > 65_535
  )
    return null;
  const allowedType = mode === "turn" ? "relay" : "host";
  if (type?.toLowerCase() !== allowedType) return null;
  const normalizedAddress =
    mode === "turn" ? normalizeRelayAddress(address) : isLocalAddress(address) ? address : null;
  if (!normalizedAddress) return null;
  // RFC 8656 section 3.1 keeps the relay-to-peer path on UDP even with a
  // TLS-over-TCP client. Copy only the candidate's required fields.
  return `candidate:${foundation} 1 udp ${Number(priority)} ${normalizedAddress} ${Number(port)} typ ${allowedType}`;
}

type PilotSdp = {
  description: RTCSessionDescriptionInit & { sdp: string };
  candidates: Array<RTCIceCandidateInit & { candidate: string }>;
};

export function decodeRemotePilotSdp(signal: Signal): PilotSdp {
  // Rebuild the WebRTC description from the parameters this pilot needs.
  // Pasted SDP can never set a network destination, media track, or extra data
  // transport. ICE receives the checked candidates only after local approval.
  const lines = signal.sdp.split(/\r?\n/);
  const read = (prefix: string): string => {
    const values = lines.filter((line) => line.startsWith(prefix));
    return values.length === 1 ? (values[0]?.slice(prefix.length) ?? "") : "";
  };
  const media = read("m=");
  const ufrag = read("a=ice-ufrag:");
  const password = read("a=ice-pwd:");
  const fingerprint = read("a=fingerprint:sha-256 ");
  const setup = read("a=setup:");
  const mid = read("a=mid:");
  const sctpPort = read("a=sctp-port:");
  if (
    lines.length > 96 ||
    !/^application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media) ||
    !/^[\w+/]{4,256}$/.test(ufrag) ||
    !/^[\w+/]{22,256}$/.test(password) ||
    !FINGERPRINT.test(fingerprint) ||
    !(signal.type === "offer" ? setup === "actpass" : setup === "active" || setup === "passive") ||
    !/^[\w-]{1,16}$/.test(mid) ||
    !/^\d{1,5}$/.test(sctpPort) ||
    Number(sctpPort) < 1 ||
    Number(sctpPort) > 65_535
  ) {
    throw new Error("The pairing text does not contain a supported data channel.");
  }
  const candidates = Array.from(
    new Set(
      lines
        .map((line) => normalizeCandidate(line, signal.mode))
        .filter((value): value is string => value !== null),
    ),
    (candidate) => ({ candidate, sdpMid: mid, sdpMLineIndex: 0 }),
  );
  if (candidates.length === 0 || candidates.length > CANDIDATE_LIMIT) {
    if (signal.mode === "turn") throw new RemotePilotPairingError("turn-failed");
    throw new Error("No supported direct peer connection was found.");
  }
  return {
    description: {
      type: signal.type,
      sdp: [
        "v=0",
        "o=- 1 1 IN IP4 127.0.0.1",
        "s=-",
        "t=0 0",
        `a=group:BUNDLE ${mid}`,
        "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
        "c=IN IP4 0.0.0.0",
        `a=mid:${mid}`,
        `a=ice-ufrag:${ufrag}`,
        `a=ice-pwd:${password}`,
        `a=fingerprint:sha-256 ${fingerprint}`,
        `a=setup:${setup}`,
        `a=sctp-port:${sctpPort}`,
        `a=max-message-size:${REMOTE_PILOT_FRAME_LIMIT}`,
        "",
      ].join("\r\n"),
    },
    candidates,
  };
}
