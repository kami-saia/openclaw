import path from "node:path";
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
import type { NodeHostOpenClawIdTarget } from "./openclaw-id-target.js";

/** W is never serialized into config, a worker descriptor or a subprocess environment. */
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
  /** Bridge callers see only a 502; this carries the locally built refusal reason. */
  onRefusal: (error: Error) => void;
}) {
  if (process.platform === "win32") {
    throw new Error("Labs OpenClaw ID node transport currently requires Unix sockets");
  }
  const binding = loadIrohBinding();
  const key = await loadNodeTunnelKey(options.stateDir);
  const signer = await ed25519SignerFromSeed(key).catch((error: unknown) => {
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
  // Serialize Discovery refreshes so probes and reconnects use the last persisted evidence.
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
        try {
          await options.persistTarget(assessed.target, target);
        } catch (error) {
          // Continuing could forget verified retirement evidence that failed to reach SQLite.
          persistenceFailure = new Error(
            "Cannot save OpenClaw ID authority; repair node state and restart before reconnecting",
            { cause: error },
          );
          options.onTerminal(persistenceFailure);
          throw persistenceFailure;
        }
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
          // Report each distinct refusal once; removal and persistence failures are terminal.
          if (
            !signal.aborted &&
            !persistenceFailure &&
            error instanceof Error &&
            !(error instanceof OpenClawIdNodeRemovedError) &&
            error.message !== lastRefusal
          ) {
            lastRefusal = error.message;
            options.onRefusal(
              // Discovery's refusal is unsigned, so it cannot stop the host like verified removal.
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
