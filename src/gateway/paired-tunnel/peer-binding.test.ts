import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkPairedTunnelBootstrapPeer,
  checkPairedTunnelDevicePeer,
  PAIRED_TUNNEL_PEER_MISMATCH_REASON,
  PAIRED_TUNNEL_UNAVAILABLE_REASON,
  pairedTunnelPeerKeyOf,
  setPairedTunnelServerKey,
} from "./peer-binding.js";
import { deriveBootstrapPeerKey, devicePeerKey } from "./peer-key.js";

const SERVER = `iroh:${"aa".repeat(32)}`;
const tunnel = (peerKey: string) => ({ kind: "paired-tunnel", peerKey });
const deviceKey = () =>
  generateKeyPairSync("ed25519")
    .publicKey.export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("base64url");

afterEach(() => setPairedTunnelServerKey(undefined));

describe("paired-tunnel peer binding", () => {
  it("leaves every other ingress untouched", async () => {
    for (const kind of ["direct-local", "direct-remote", "tailscale-serve", "openclaw-id-tunnel"]) {
      const attr = { kind, peerKey: `iroh:${"cc".repeat(32)}` };
      await expect(checkPairedTunnelBootstrapPeer(attr, "t")).resolves.toEqual({ ok: true });
      expect(checkPairedTunnelDevicePeer(attr, undefined)).toEqual({ ok: true });
      expect(pairedTunnelPeerKeyOf(attr)).toBeUndefined();
    }
    await expect(checkPairedTunnelBootstrapPeer(undefined, "t")).resolves.toEqual({ ok: true });
  });

  it("fails closed for bootstrap redemption while no tunnel key is published", async () => {
    const peer = tunnel(await deriveBootstrapPeerKey("t", SERVER));
    await expect(checkPairedTunnelBootstrapPeer(peer, "t")).resolves.toEqual({
      ok: false,
      reason: PAIRED_TUNNEL_UNAVAILABLE_REASON,
    });
  });

  it("redeems a bootstrap token only from the key derived from it", async () => {
    setPairedTunnelServerKey(SERVER);
    const own = tunnel(await deriveBootstrapPeerKey("t", SERVER));
    const other = tunnel(await deriveBootstrapPeerKey("other", SERVER));
    await expect(checkPairedTunnelBootstrapPeer(own, "t")).resolves.toEqual({ ok: true });
    await expect(checkPairedTunnelBootstrapPeer(other, "t")).resolves.toEqual({
      ok: false,
      reason: PAIRED_TUNNEL_PEER_MISMATCH_REASON,
    });
  });

  it("honours a device credential only from that device's own key", () => {
    const mine = deviceKey();
    const theirs = deviceKey();
    const peer = tunnel(devicePeerKey(mine)!);
    expect(pairedTunnelPeerKeyOf(peer)).toBe(peer.peerKey);
    expect(checkPairedTunnelDevicePeer(peer, mine)).toEqual({ ok: true });
    for (const key of [theirs, undefined, "garbage"]) {
      expect(checkPairedTunnelDevicePeer(peer, key)).toEqual({
        ok: false,
        reason: PAIRED_TUNNEL_PEER_MISMATCH_REASON,
      });
    }
  });
});
