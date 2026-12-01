// Iroh endpoint keys a paired-tunnel peer may present (eyrie-relay design):
// - a paired device dials with its device identity key, so its tunnel key is
//   the iroh form of the Ed25519 `device.publicKey` it signs every connect with;
// - a phone redeeming a setup code dials with a one-time key derived from the
//   bootstrap token and the Gateway's tunnel key, so only QR holders can reach
//   the tunnel while the code is live and nothing is admitted after it is used.
import {
  base64urlToBytes,
  ed25519SignerFromSeed,
  formatIrohEndpointKey,
  hkdfSha256,
  utf8,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { normalizeEd25519PublicKeyBase64Url } from "../../infra/ed25519-signature.js";

/** HKDF info binding the bootstrap seed to this protocol and version. */
export const PAIRED_TUNNEL_BOOTSTRAP_INFO = "openclaw/paired-tunnel/bootstrap/v1";

/**
 * The tunnel key of a paired device: `iroh:<hex>` of its raw Ed25519 public key.
 * Accepts every form a device key is stored in (PEM, base64, base64url).
 */
export function devicePeerKey(publicKey: string): string | undefined {
  let raw: Uint8Array;
  try {
    const normalized = normalizeEd25519PublicKeyBase64Url(publicKey);
    if (!normalized) {
      return undefined;
    }
    raw = base64urlToBytes(normalized);
  } catch {
    return undefined;
  }
  return raw.length === 32 ? formatIrohEndpointKey(raw) : undefined;
}

/**
 * The one-time tunnel key a phone dials with while redeeming `bootstrapToken`.
 * `serverKey` is the Gateway's own tunnel endpoint key (`iroh:<hex>`), the salt
 * that keeps the key specific to this Gateway.
 */
export async function deriveBootstrapPeerKey(
  bootstrapToken: string,
  serverKey: string,
): Promise<string> {
  const seed = await hkdfSha256(utf8(bootstrapToken), serverKey, PAIRED_TUNNEL_BOOTSTRAP_INFO, 32);
  try {
    const signer = await ed25519SignerFromSeed(seed);
    return formatIrohEndpointKey(signer.publicKey);
  } finally {
    seed.fill(0);
  }
}
