import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindPairedTunnelVerifiers } from "./bound-verifiers.js";
import {
  PAIRED_TUNNEL_PEER_MISMATCH_REASON,
  PAIRED_TUNNEL_UNAVAILABLE_REASON,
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

function base() {
  return {
    verifyBootstrapToken: vi.fn(async () => ({ ok: true as const })),
    verifyDeviceToken: vi.fn(async () => ({ ok: true })),
  };
}
const bootParams = { deviceId: "d", publicKey: "p", token: "qr", role: "node", scopes: [] };
const devParams = { deviceId: "d", token: "dt", role: "node", scopes: [] };

afterEach(() => setPairedTunnelServerKey(undefined));

describe("bindPairedTunnelVerifiers", () => {
  it("returns the base verifiers untouched off the tunnel", () => {
    const b = base();
    for (const kind of ["direct-local", "direct-remote", "tailscale-serve", "openclaw-id-tunnel"]) {
      expect(bindPairedTunnelVerifiers({ kind, peerKey: "iroh:x" }, undefined, b as never)).toBe(b);
    }
    expect(bindPairedTunnelVerifiers(undefined, undefined, b as never)).toBe(b);
  });

  it("redeems a setup code only from its derived key and only while the tunnel runs", async () => {
    const b = base();
    const own = tunnel(await deriveBootstrapPeerKey("qr", SERVER));
    await expect(
      bindPairedTunnelVerifiers(own, undefined, b as never).verifyBootstrapToken(
        bootParams as never,
      ),
    ).resolves.toEqual({ ok: false, reason: PAIRED_TUNNEL_UNAVAILABLE_REASON });
    setPairedTunnelServerKey(SERVER);
    await expect(
      bindPairedTunnelVerifiers(own, undefined, b as never).verifyBootstrapToken(
        bootParams as never,
      ),
    ).resolves.toEqual({ ok: true });
    const other = tunnel(await deriveBootstrapPeerKey("other", SERVER));
    await expect(
      bindPairedTunnelVerifiers(other, undefined, b as never).verifyBootstrapToken(
        bootParams as never,
      ),
    ).resolves.toEqual({ ok: false, reason: PAIRED_TUNNEL_PEER_MISMATCH_REASON });
    expect(b.verifyBootstrapToken).toHaveBeenCalledTimes(1);
  });

  it("refuses one device's token from another device's tunnel key", async () => {
    const b = base();
    const mine = deviceKey();
    const theirs = deviceKey();
    const peer = tunnel(devicePeerKey(theirs)!);
    await expect(
      bindPairedTunnelVerifiers(peer, mine, b as never).verifyDeviceToken(devParams),
    ).resolves.toEqual({ ok: false, reason: PAIRED_TUNNEL_PEER_MISMATCH_REASON });
    expect(b.verifyDeviceToken).not.toHaveBeenCalled();
    await expect(
      bindPairedTunnelVerifiers(tunnel(devicePeerKey(mine)!), mine, b as never).verifyDeviceToken(
        devParams,
      ),
    ).resolves.toEqual({ ok: true });
  });
});
