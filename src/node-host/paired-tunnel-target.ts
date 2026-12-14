import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIrohEndpointKey } from "../../packages/openclaw-id-protocol/src/index.js";

/** Pinned Gateway paired-tunnel target persisted in node-host SQLite config. */
export type SavedNodeHostPairedTunnelTarget = {
  relayUrl: string;
  serverKey: string;
};

const RELAY_LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Validates a paired-tunnel relay URL: HTTPS (or loopback HTTP), rejecting userinfo and fragments. */
export function normalizePairedTunnelRelayUrl(value: unknown, label = "relayUrl"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`invalid paired-tunnel ${label}: expected a non-empty URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error(`invalid paired-tunnel ${label}: malformed URL`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`invalid paired-tunnel ${label}: credentials are not allowed in relay URL`);
  }
  if (parsed.hash) {
    throw new Error(`invalid paired-tunnel ${label}: URL fragment is not allowed`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && RELAY_LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`invalid paired-tunnel ${label}: must use https (or http only on loopback)`);
  }
  return parsed.toString();
}

export function normalizePairedTunnelServerKey(value: unknown, label = "serverKey"): string {
  if (typeof value !== "string" || !isIrohEndpointKey(value.trim())) {
    throw new Error(`invalid paired-tunnel ${label}: expected iroh:<64-hex>`);
  }
  return value.trim();
}

export function parseSavedNodeHostPairedTunnelTarget(
  value: unknown,
): SavedNodeHostPairedTunnelTarget {
  if (!isRecord(value)) {
    throw new Error("invalid node-host paired-tunnel target: expected an object");
  }
  return {
    relayUrl: normalizePairedTunnelRelayUrl(value.relayUrl),
    serverKey: normalizePairedTunnelServerKey(value.serverKey),
  };
}

/** True when both targets pin the same Gateway tunnel identity (relay URL changes stay compatible). */
export function sameNodeHostPairedTunnelPin(
  a?: SavedNodeHostPairedTunnelTarget,
  b?: SavedNodeHostPairedTunnelTarget,
): boolean {
  return Boolean(a && b && a.serverKey === b.serverKey);
}

/** Canonical origin-scope key bound to the pinned Gateway serverKey, never a loopback fallback. */
export function formatPairedTunnelScopeUrl(
  target: SavedNodeHostPairedTunnelTarget,
  contextPath?: string,
): string {
  const normalizedPath = contextPath
    ? contextPath.startsWith("/")
      ? contextPath
      : `/${contextPath}`
    : "";
  return `paired-tunnel://${target.serverKey.slice(5)}${normalizedPath}`;
}
