export type RemotePilotConnectionMode = "direct" | "turn";

export interface RemotePilotTurnSettings {
  readonly host: string;
  readonly port: string;
  readonly username: string;
  readonly password: string;
}

export type RemotePilotTransport =
  | { readonly mode: "direct" }
  | { readonly mode: "turn"; readonly turn: RemotePilotTurnSettings };

const errorMessages = {
  "mode-mismatch": "Both devices must choose the same connection type.",
  "turn-settings": "Enter a TURN server host, port, and temporary credentials.",
  "turn-failed":
    "Club Code could not open a TURN relay. Check the server and temporary credentials.",
  "turn-timeout": "The TURN relay did not respond in time. Check the server and try again.",
} as const;

export class RemotePilotPairingError extends Error {
  constructor(kind: keyof typeof errorMessages) {
    super(errorMessages[kind]);
  }
}

export function getRemotePilotPairingMessage(error: unknown, fallback: string): string {
  return error instanceof RemotePilotPairingError ? error.message : fallback;
}

function parseTurnHost(input: string): string | null {
  const host = input.trim().toLowerCase();
  if (host.length === 0 || host.length > 253) return null;
  try {
    if (/^(?:\[[a-f0-9:]+\]|[a-f0-9:]+)$/.test(host) && host.includes(":")) {
      return new URL(`https://${host.startsWith("[") ? host : `[${host}]`}`).hostname;
    }
    // Accept a DNS name or canonical dotted IPv4 address. URL normalization
    // rejects short, octal, hexadecimal, and other ambiguous address forms.
    if (!host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      return null;
    }
    return new URL(`https://${host}`).hostname === host ? host : null;
  } catch {
    return null;
  }
}

export function createRemotePilotPeerConfiguration(
  transport?: RemotePilotTransport,
): RTCConfiguration {
  const base: RTCConfiguration = { iceCandidatePoolSize: 0, bundlePolicy: "max-bundle" };
  if (transport?.mode !== "turn") return { ...base, iceServers: [] };

  const { host, port, username, password } = transport.turn;
  const normalizedHost = parseTurnHost(host);
  const credentialPattern = /^[\x21-\x7e]{1,256}$/;
  if (
    !normalizedHost ||
    !/^[1-9]\d{0,4}$/.test(port) ||
    Number(port) > 65_535 ||
    !credentialPattern.test(username) ||
    !credentialPattern.test(password)
  ) {
    throw new RemotePilotPairingError("turn-settings");
  }
  return {
    ...base,
    iceTransportPolicy: "relay",
    iceServers: [
      { urls: `turns:${normalizedHost}:${port}?transport=tcp`, username, credential: password },
    ],
  };
}
