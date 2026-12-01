// One home for credential checks over the paired tunnel: every path that
// verifies a bootstrap or device token for a device (WS connect, watch-node
// HTTP) wraps its verifiers here, so no path can skip the peer-key binding.
import { verifyDeviceBootstrapToken } from "../../infra/device-bootstrap.js";
import { verifyDeviceToken } from "../../infra/device-pairing-tokens.js";
import { checkPairedTunnelBootstrapPeer, checkPairedTunnelDevicePeer } from "./peer-binding.js";

type IngressLike = { kind: string; peerKey?: string } | undefined;

export type DeviceCredentialVerifiers = {
  verifyBootstrapToken: typeof verifyDeviceBootstrapToken;
  verifyDeviceToken: typeof verifyDeviceToken;
};

/**
 * Wraps `base` so that, over the paired tunnel, a bootstrap token verifies only
 * from the key derived from it and a device token only from `devicePublicKey`'s
 * own key. Every other ingress gets `base` unchanged.
 */
export function bindPairedTunnelVerifiers(
  attribution: IngressLike,
  devicePublicKey: string | undefined,
  base: DeviceCredentialVerifiers = {
    verifyBootstrapToken: verifyDeviceBootstrapToken,
    verifyDeviceToken,
  },
): DeviceCredentialVerifiers {
  if (attribution?.kind !== "paired-tunnel") {
    return base;
  }
  return {
    async verifyBootstrapToken(params) {
      const peer = await checkPairedTunnelBootstrapPeer(attribution, params.token);
      return peer.ok ? await base.verifyBootstrapToken(params) : { ok: false, reason: peer.reason };
    },
    async verifyDeviceToken(params) {
      const peer = checkPairedTunnelDevicePeer(attribution, devicePublicKey);
      return peer.ok ? await base.verifyDeviceToken(params) : { ok: false, reason: peer.reason };
    },
  };
}
