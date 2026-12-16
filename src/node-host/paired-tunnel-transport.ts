import crypto from "node:crypto";
import {
  CLIENT_KEEP_ALIVE_MS,
  ed25519SignerFromSeed,
  formatIrohEndpointKey,
  hkdfSha256,
  utf8,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { loadIrohBinding } from "../gateway/openclaw-id/tunnel-child/addon.js";
import { devicePeerKey, PAIRED_TUNNEL_BOOTSTRAP_INFO } from "../gateway/paired-tunnel/peer-key.js";
import type { DeviceIdentity } from "../infra/device-identity.js";
import { startIrohLocalBridge, type IrohLocalBridgeMode } from "./iroh-local-bridge.js";
import { NodeTunnelConnection } from "./openclaw-id-connection.js";
import type { SavedNodeHostPairedTunnelTarget } from "./paired-tunnel-target.js";

/** Extracts the raw 32-byte Ed25519 seed from a persisted PEM private key and verifies its peer key. */
export async function extractDeviceIdentityEd25519Seed(
  identity: Pick<DeviceIdentity, "publicKeyPem" | "privateKeyPem">,
): Promise<{ seed: Buffer; peerKey: string }> {
  const jwk = crypto.createPrivateKey(identity.privateKeyPem).export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.d !== "string") {
    throw new Error("node device identity is not an Ed25519 private key");
  }
  const seed = Buffer.from(jwk.d, "base64url");
  if (seed.length !== 32) {
    seed.fill(0);
    throw new Error("node device identity Ed25519 seed must be 32 bytes");
  }
  const expectedPeerKey = devicePeerKey(identity.publicKeyPem);
  const signer = await ed25519SignerFromSeed(seed).catch((error: unknown) => {
    seed.fill(0);
    throw error;
  });
  const derivedPeerKey = formatIrohEndpointKey(signer.publicKey);
  if (!expectedPeerKey || derivedPeerKey !== expectedPeerKey) {
    seed.fill(0);
    throw new Error("node device identity private key does not match public key");
  }
  return { seed, peerKey: derivedPeerKey };
}

export type PairedTunnelMode = "bootstrap" | "device";

export type NodePairedTunnelTransport = {
  url: string;
  bridgeMode: IrohLocalBridgeMode;
  mode(): PairedTunnelMode;
  peerKey(): string;
  /**
   * Switches this bridge from its one-time bootstrap endpoint to the node's permanent
   * Ed25519 device-identity endpoint after durable device-token receipt, closing active
   * bootstrap WebSockets so GatewayClient reconnects with the device token before ready.
   */
  promoteToDeviceIdentity(): Promise<void>;
  formatDiagnostic(message: string): string;
  close(): Promise<void>;
};

/**
 * Outbound paired-tunnel transport for node-host (Linux, macOS, and Windows).
 * Dials the pinned Gateway serverKey through relayUrl with no OpenClaw ID Discovery call
 * and no inbound listening ports.
 */
export async function startNodePairedTunnelTransport(options: {
  target: SavedNodeHostPairedTunnelTarget;
  deviceIdentity: Pick<DeviceIdentity, "publicKeyPem" | "privateKeyPem">;
  /** When present, generation 0 dials with the one-time bootstrap key until promoteToDeviceIdentity(). */
  bootstrapToken?: string;
  contextPath?: string;
  directAddrs?: string[];
  /** Default true (NAT punch with relay fallback); set false for strict relay-only dialing. */
  ipTransports?: boolean;
  bridgeMode?: IrohLocalBridgeMode;
  onTerminal: (error: Error) => void;
}): Promise<NodePairedTunnelTransport> {
  const binding = loadIrohBinding();
  const ipTransports = options.ipTransports ?? true;

  type ActiveGeneration = {
    id: number;
    mode: PairedTunnelMode;
    peerKey: string;
    session: NodeTunnelConnection;
  };

  let nextGenId = 1;
  let closed = false;
  let active: ActiveGeneration;

  const startGeneration = async (mode: PairedTunnelMode): Promise<ActiveGeneration> => {
    const genId = nextGenId++;
    let seed: Buffer;
    let peerKey: string;
    if (mode === "bootstrap") {
      if (!options.bootstrapToken) {
        throw new Error("paired-tunnel bootstrap mode requires a bootstrap token");
      }
      const derived = await hkdfSha256(
        utf8(options.bootstrapToken),
        options.target.serverKey,
        PAIRED_TUNNEL_BOOTSTRAP_INFO,
        32,
      );
      seed = Buffer.from(derived);
      derived.fill(0);
      const signer = await ed25519SignerFromSeed(seed).catch((error: unknown) => {
        seed.fill(0);
        throw error;
      });
      peerKey = formatIrohEndpointKey(signer.publicKey);
    } else {
      const extracted = await extractDeviceIdentityEd25519Seed(options.deviceIdentity);
      seed = extracted.seed;
      peerKey = extracted.peerKey;
    }

    const endpoint = await binding
      .bind({
        secretKey: seed,
        relayUrl: options.target.relayUrl,
        ipTransports,
        keepAliveMs: CLIENT_KEEP_ALIVE_MS,
      })
      .finally(() => seed.fill(0));

    // Gateway sends WS ticks every 30s (TICK_INTERVAL_MS); only probe a pinned paired tunnel
    // after genuine receive silence (>45s) instead of dialing every 5s.
    const session = new NodeTunnelConnection({
      endpoint,
      resolveTarget: async () => ({
        serverKey: options.target.serverKey,
        relayUrl: options.target.relayUrl,
      }),
      directAddrs: options.directAddrs,
      livenessSilenceMs: 45_000,
      livenessReprobeMs: 30_000,
      onTerminal: (error) => {
        // Ignore late not_a_member/revoked closes from a retired bootstrap generation.
        if (closed || active.id !== genId) {
          return;
        }
        options.onTerminal(error);
      },
    });
    return { id: genId, mode, peerKey, session };
  };

  active = await startGeneration(options.bootstrapToken ? "bootstrap" : "device");

  let bridge;
  try {
    bridge = await startIrohLocalBridge({
      getConnection: () => active.session.connection(),
      onActivity: (conn) => active.session.noteActivity(conn),
      mode: options.bridgeMode,
      contextPath: options.contextPath,
      unavailableBody: "Paired tunnel unavailable",
    });
  } catch (error) {
    await active.session.close();
    throw error;
  }

  let promotion: Promise<void> | undefined;

  return {
    url: bridge.url,
    bridgeMode: bridge.mode,
    mode: () => active.mode,
    peerKey: () => active.peerKey,
    async promoteToDeviceIdentity(): Promise<void> {
      if (closed || active.mode === "device") {
        return;
      }
      if (!promotion) {
        promotion = (async () => {
          const previous = active;
          const next = await startGeneration("device");
          if (closed) {
            await next.session.close();
            return;
          }
          active = next;
          // Close active bootstrap WebSockets beforeGatewayClient fires onHelloOk so the client
          // reconnects over the permanent device-key endpoint with its newly stored device token.
          bridge.closeActiveWebSockets(1012, "paired-tunnel switched to device identity");
          await previous.session.close().catch(() => {});
        })().finally(() => {
          promotion = undefined;
        });
      }
      await promotion;
    },
    formatDiagnostic(message: string): string {
      const kind = active.session.pathKind();
      const route = kind === "direct" ? "direct" : kind === "relay" ? "relayed" : "not connected";
      const label = `${options.target.serverKey.slice(0, 17)}... via paired-tunnel (${route})`;
      return bridge.scrubDiagnostic(message, label);
    },
    async close() {
      closed = true;
      await bridge.close();
      await active.session.close();
    },
  };
}
