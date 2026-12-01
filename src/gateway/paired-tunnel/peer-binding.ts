// Binds credentials presented over the paired tunnel to the iroh key that
// carried them. Ordinary ingress is untouched: the same device and bootstrap
// tokens keep working directly, so a phone can go direct-first and fall back
// to the relay without a second credential.
// - A bootstrap token is redeemable over the tunnel only from the key derived
//   from it, so a leaked token cannot be redeemed from another tunnel peer.
// - A device token is accepted over the tunnel only from the device's own key,
//   so one paired device cannot ride another's token.
// The paired-tunnel service publishes its endpoint key while the tunnel runs;
// with none published every bootstrap redemption over the tunnel fails closed.
import { deriveBootstrapPeerKey, devicePeerKey } from "./peer-key.js";

export const PAIRED_TUNNEL_PEER_MISMATCH_REASON = "paired_tunnel_peer_mismatch";
export const PAIRED_TUNNEL_UNAVAILABLE_REASON = "paired_tunnel_unavailable";

type IngressLike = { kind: string; peerKey?: string };
type PeerCheck = { ok: true } | { ok: false; reason: string };

let serverKey: string | undefined;

/** Publishes (or clears) the Gateway's paired-tunnel endpoint key. */
export function setPairedTunnelServerKey(key: string | undefined): void {
  serverKey = key;
}

/** The published paired-tunnel endpoint key, if the tunnel is running. */
export function getPairedTunnelServerKey(): string | undefined {
  return serverKey;
}

/** The authenticated tunnel peer key, or undefined for any other ingress. */
export function pairedTunnelPeerKeyOf(attribution: IngressLike | undefined): string | undefined {
  return attribution?.kind === "paired-tunnel" ? attribution.peerKey : undefined;
}

/** A bootstrap token over the tunnel must arrive from the key derived from it. */
export async function checkPairedTunnelBootstrapPeer(
  attribution: IngressLike | undefined,
  bootstrapToken: string,
): Promise<PeerCheck> {
  if (attribution?.kind !== "paired-tunnel") {
    return { ok: true };
  }
  const key = serverKey;
  if (!key) {
    return { ok: false, reason: PAIRED_TUNNEL_UNAVAILABLE_REASON };
  }
  const expected = await deriveBootstrapPeerKey(bootstrapToken, key);
  return attribution.peerKey === expected
    ? { ok: true }
    : { ok: false, reason: PAIRED_TUNNEL_PEER_MISMATCH_REASON };
}

/** A device credential over the tunnel must arrive from that device's own key. */
export function checkPairedTunnelDevicePeer(
  attribution: IngressLike | undefined,
  devicePublicKey: string | undefined,
): PeerCheck {
  if (attribution?.kind !== "paired-tunnel") {
    return { ok: true };
  }
  const expected = devicePublicKey ? devicePeerKey(devicePublicKey) : undefined;
  return expected !== undefined && attribution.peerKey === expected
    ? { ok: true }
    : { ok: false, reason: PAIRED_TUNNEL_PEER_MISMATCH_REASON };
}
