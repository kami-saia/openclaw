import path from "node:path";
import type { Connection } from "../../crates/openclaw-iroh-node/index.js";
import {
  CLIENT_KEEP_ALIVE_MS,
  ed25519SignerFromSeed,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { resolveStateDir } from "../config/paths.js";
import { loadIrohBinding } from "../gateway/openclaw-id/tunnel-child/addon.js";
import { loadOrCreateEndpointKey } from "../gateway/openclaw-id/tunnel-child/keyfile.js";
import { startIrohLocalBridge } from "./iroh-local-bridge.js";
import { NodeTunnelConnection } from "./openclaw-id-connection.js";
import {
  assessNodeDescriptor,
  nodeDiscoveryCall,
  NodeDiscoveryError,
  OpenClawIdNodeRemovedError,
} from "./openclaw-id-discovery.js";
import {
  sameNodeHostOpenClawIdScope,
  type NodeHostOpenClawIdTarget,
} from "./openclaw-id-target.js";
import { admitNodeV2 } from "./openclaw-id-v2-channel.js";
import { refreshNodeV2Route } from "./openclaw-id-v2-enrollment.js";
import { loadNodeV2Identity } from "./openclaw-id-v2-identity.js";

export async function loadNodeTunnelKey(stateDir = resolveStateDir()): Promise<Buffer> {
  return (await loadOrCreateEndpointKey(path.join(stateDir, "node-openclaw-id", "endpoint.key")))
    .key;
}

/** A private Unix bridge lets worker processes share W without receiving its key. */
export async function startNodeTunnelTransport(options: {
  target: NodeHostOpenClawIdTarget;
  readTarget: () => Promise<NodeHostOpenClawIdTarget>;
  persistTarget: (
    next: NodeHostOpenClawIdTarget,
    expected: NodeHostOpenClawIdTarget,
  ) => Promise<unknown>;
  stateDir?: string;
  directAddrs?: string[];
  onTerminal: (error: Error) => void;
  onRefusal: (error: Error) => void;
}) {
  if (process.platform === "win32") {
    throw new Error("Labs OpenClaw ID node transport currently requires Unix sockets");
  }
  const binding = loadIrohBinding();
  const identity =
    options.target.v === 2 ? await loadNodeV2Identity(options.target, options.stateDir) : undefined;
  const key = identity ? await identity.endpointKey() : await loadNodeTunnelKey(options.stateDir);
  const signer = identity
    ? undefined
    : await ed25519SignerFromSeed(key).catch((error: unknown) => {
        key.fill(0);
        throw error;
      });
  const endpoint = await binding
    .bind({
      secretKey: key,
      relayUrl: options.target.relayUrl,
      ipTransports: true,
      keepAliveMs: CLIENT_KEEP_ALIVE_MS,
    })
    .finally(() => key.fill(0));
  if (identity && identity.peerKey !== `iroh:${endpoint.id()}`) {
    await endpoint.close();
    throw new Error("Unexpected OpenClaw ID node endpoint; re-join this node");
  }
  let refresh = Promise.resolve();
  let persistenceFailure: Error | undefined;
  let lastRefusal: string | undefined;
  const session = new NodeTunnelConnection({
    endpoint,
    resolveTarget: (signal) => {
      const result = refresh.then(async () => {
        signal.throwIfAborted();
        if (persistenceFailure) {
          throw persistenceFailure;
        }
        const target = await options.readTarget();
        if (!sameNodeHostOpenClawIdScope(options.target, target)) {
          throw new Error("OpenClaw ID node target changed; restart the node host");
        }
        const persist = async (next: NodeHostOpenClawIdTarget) => {
          try {
            await options.persistTarget(next, target);
          } catch (error) {
            persistenceFailure = new Error(
              "Cannot save OpenClaw ID authority; repair node state and restart before reconnecting",
              { cause: error },
            );
            options.onTerminal(persistenceFailure);
            throw persistenceFailure;
          }
        };
        if (target.v === 2 && identity) {
          const verified = await refreshNodeV2Route(target, signal);
          signal.throwIfAborted();
          const next = { ...target, route: verified.route.checkpoint };
          await persist(next);
          signal.throwIfAborted();
          return {
            serverKey: verified.route.serverKey,
            relayUrl: target.relayUrl,
            admit: (conn: Connection, channelSignal: AbortSignal) =>
              admitNodeV2(conn, channelSignal, identity, next, verified),
          };
        }
        if (target.v === 2 || !signer) {
          throw new Error("OpenClaw ID node target version changed");
        }
        const raw = await nodeDiscoveryCall({
          origin: target.discoveryUrl,
          signer,
          clawId: target.pin.claw_id,
          endpoint: "getNodeDescriptor",
          signal,
        });
        const assessed = await assessNodeDescriptor(raw, {
          hostname: target.hostname,
          pin: target.pin,
          discoveryUrl: target.discoveryUrl,
          relayUrl: target.relayUrl,
          stored: target.freshness,
          peerKey: `iroh:${endpoint.id()}`,
        });
        signal.throwIfAborted();
        await persist(assessed.target);
        if (assessed.error) {
          throw assessed.error;
        }
        signal.throwIfAborted();
        return {
          serverKey: assessed.target.evidence.binding.body.k_srv,
          relayUrl: assessed.target.relayUrl,
        };
      });
      refresh = result.then(
        () => {
          lastRefusal = undefined;
        },
        (error: unknown) => {
          if (
            !signal.aborted &&
            !persistenceFailure &&
            error instanceof Error &&
            !(error instanceof OpenClawIdNodeRemovedError) &&
            error.message !== lastRefusal
          ) {
            lastRefusal = error.message;
            options.onRefusal(
              error instanceof NodeDiscoveryError && error.code === "forbidden"
                ? new Error(
                    "Discovery does not list this node for the claw; retrying. If the owner removed this node, re-join it with a new link.",
                  )
                : error,
            );
          }
        },
      );
      return result;
    },
    directAddrs: options.directAddrs,
    onTerminal: options.onTerminal,
  });

  let bridge;
  try {
    bridge = await startIrohLocalBridge({
      getConnection: () => session.connection(),
      mode: "unix-socket",
      unavailableBody: "OpenClaw ID tunnel unavailable",
    });
  } catch (error) {
    await session.close();
    throw error;
  }

  return {
    url: bridge.url,
    formatDiagnostic(message: string): string {
      const kind = session.pathKind();
      const route = kind === "direct" ? "direct" : kind === "relay" ? "relayed" : "not connected";
      const target = `${options.target.hostname} via OpenClaw ID (${route})`;
      return bridge.scrubDiagnostic(message, target);
    },
    peerKey: `iroh:${endpoint.id()}`,
    async close() {
      await bridge.close();
      await session.close();
    },
  };
}
