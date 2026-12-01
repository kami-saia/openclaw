// Relay access for devices already paired with this Gateway. Runs the shared
// iroh tunnel runtime under its own profile and keeps its admitted set equal to:
// - the device key of every paired device that still holds an unrevoked token;
// - the one-time key derived from every live setup code (see peer-key.ts).
// Nothing else reaches the tunnel: unknown keys are refused by the child before
// a stream opens, and every request still authenticates normally (auth.ts).
import type { Server as HttpServer } from "node:http";
import type { GatewayPairedTunnelConfig } from "../../config/types.gateway.js";
import type { PairedDevice } from "../../infra/device-pairing.types.js";
import type { TunnelReadyMessage } from "../openclaw-id/tunnel-ipc.js";
import type { TunnelRuntime, TunnelRuntimeSettings } from "../openclaw-id/tunnel-runtime.js";
import type { TunnelSupervisorStatus } from "../openclaw-id/tunnel-supervisor.js";
import { setPairedTunnelServerKey } from "./peer-binding.js";
import { deriveBootstrapPeerKey, devicePeerKey } from "./peer-key.js";

export type PairedTunnelStatus =
  | { state: "off" }
  | { state: "unconfigured"; missing: Array<keyof GatewayPairedTunnelConfig> }
  | { state: "failed"; reason: string }
  | { state: "on"; tunnel: TunnelSupervisorStatus };

/** Longest delay Node timers accept; a later expiry re-arms when this fires. */
const MAX_TIMER_MS = 2_147_483_647;

type Logger = { info: (message: string) => void; warn: (message: string) => void };

type LiveBootstrapToken = { token: string; expiresAtMs: number };

/** Admission inputs, read fresh on every resync. Injectable for tests. */
export type PairedTunnelAdmissionSource = {
  pairedDevices: () => Promise<readonly PairedDevice[]>;
  liveBootstrapTokens: () => Promise<readonly LiveBootstrapToken[]>;
  /** Subscribes to pairing commits that may change admission; returns unsubscribe. */
  onChange: (listener: () => void) => () => void;
};

type StartRuntime = (params: {
  settings: TunnelRuntimeSettings;
  gatewayServer: () => HttpServer | undefined;
  membership: { seq: number; admitted: string[] };
  boundEndpointKey: () => string | undefined;
  log: Logger;
  onStatus: (status: TunnelSupervisorStatus) => void;
  profile: { name: string; transportKind: "paired-tunnel" };
  onReady: (ready: TunnelReadyMessage) => void;
}) => Promise<Pick<TunnelRuntime, "settings" | "pushMembership" | "stop">>;

export const PAIRED_TUNNEL_PROFILE = {
  name: "paired-tunnel",
  transportKind: "paired-tunnel",
} as const;

function isEnabled(config: GatewayPairedTunnelConfig | undefined): boolean {
  return config?.enabled === true;
}

function resolveSettings(
  config: GatewayPairedTunnelConfig,
  stateDir: string,
): TunnelRuntimeSettings | { missing: Array<keyof GatewayPairedTunnelConfig> } {
  if (!config.relayUrl) {
    return { missing: ["relayUrl"] };
  }
  // Devices reach the Gateway over an end-to-end encrypted tunnel.
  return { stateDir, relayUrl: config.relayUrl, forwardedProto: "https" };
}

function sameSettings(a: TunnelRuntimeSettings, b: TunnelRuntimeSettings): boolean {
  return (
    a.stateDir === b.stateDir && a.relayUrl === b.relayUrl && a.forwardedProto === b.forwardedProto
  );
}

/** A device keeps tunnel access while it holds at least one unrevoked token. */
function holdsLiveToken(device: PairedDevice): boolean {
  return Object.values(device.tokens ?? {}).some((token) => token.revokedAtMs === undefined);
}

/** The admitted peer keys and the earliest time one of them lapses. */
export async function resolvePairedTunnelAdmission(params: {
  serverKey: string;
  paired: readonly PairedDevice[];
  tokens: readonly LiveBootstrapToken[];
  nowMs: number;
}): Promise<{ admitted: string[]; nextExpiryMs: number | undefined }> {
  const admitted = new Set<string>();
  for (const device of params.paired) {
    const key = holdsLiveToken(device) ? devicePeerKey(device.publicKey) : undefined;
    if (key) {
      admitted.add(key);
    }
  }
  let nextExpiryMs: number | undefined;
  for (const live of params.tokens) {
    if (live.expiresAtMs < params.nowMs) {
      continue;
    }
    admitted.add(await deriveBootstrapPeerKey(live.token, params.serverKey));
    nextExpiryMs =
      nextExpiryMs === undefined ? live.expiresAtMs : Math.min(nextExpiryMs, live.expiresAtMs);
  }
  return { admitted: [...admitted].toSorted(), nextExpiryMs };
}

async function defaultAdmissionSource(): Promise<PairedTunnelAdmissionSource> {
  const [readonly, worker] = await Promise.all([
    import("../../infra/device-pairing-store-readonly.js"),
    import("../../infra/device-pairing-worker.js"),
  ]);
  return {
    pairedDevices: async () =>
      (await readonly.listDevicePairingStoreRecordsReadOnly(undefined, true)).paired,
    liveBootstrapTokens: () => readonly.listLiveDeviceBootstrapTokensReadOnly(),
    onChange: (listener) => worker.onDevicePairingAdmissionChange(() => listener()),
  };
}

export function createPairedTunnelService(params: {
  getConfig: () => GatewayPairedTunnelConfig | undefined;
  getStateDir: () => string;
  getGatewayServer: () => HttpServer | undefined;
  log: Logger;
  /** Test seams. */
  admissionSource?: () => Promise<PairedTunnelAdmissionSource>;
  startRuntime?: StartRuntime;
  now?: () => number;
}) {
  const now = params.now ?? Date.now;
  let status: PairedTunnelStatus = { state: "off" };
  let runtime: Awaited<ReturnType<StartRuntime>> | undefined;
  let serverKey: string | undefined;
  let source: PairedTunnelAdmissionSource | undefined;
  let unsubscribe: (() => void) | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let seq = 0;
  // Bumped on every start and stop; callbacks from an older runtime are ignored.
  let generation = 0;
  let closed = false;
  // Every lifecycle step and resync runs in order on one queue.
  let queue: Promise<void> = Promise.resolve();
  let resyncQueued = false;

  const enqueue = (step: () => Promise<void>): Promise<void> => {
    queue = queue.then(step, step);
    return queue;
  };

  const clearExpiryTimer = () => {
    if (expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };

  const resyncNow = async () => {
    resyncQueued = false;
    const current = runtime;
    const key = serverKey;
    if (!current || !key || !source) {
      return;
    }
    clearExpiryTimer();
    try {
      const [paired, tokens] = await Promise.all([
        source.pairedDevices(),
        source.liveBootstrapTokens(),
      ]);
      const { admitted, nextExpiryMs } = await resolvePairedTunnelAdmission({
        serverKey: key,
        paired,
        tokens,
        nowMs: now(),
      });
      // A stop or restart while reading leaves this result stale.
      if (runtime !== current || serverKey !== key) {
        return;
      }
      seq += 1;
      current.pushMembership(seq, admitted);
      if (nextExpiryMs !== undefined) {
        // One past expiry: a token is live through its expiry millisecond.
        expiryTimer = setTimeout(
          resync,
          Math.min(MAX_TIMER_MS, Math.max(0, nextExpiryMs - now() + 1)),
        );
        expiryTimer.unref?.();
      }
    } catch (error) {
      // Admission fails closed: the previous set stays until the next change.
      params.log.warn(`paired-tunnel: could not refresh admitted devices: ${String(error)}`);
    }
  };

  /** Coalesces bursts of pairing changes into one queued resync. */
  const resync = () => {
    if (resyncQueued || closed) {
      return;
    }
    resyncQueued = true;
    void enqueue(resyncNow);
  };

  const stopRuntime = async () => {
    clearExpiryTimer();
    unsubscribe?.();
    unsubscribe = undefined;
    serverKey = undefined;
    setPairedTunnelServerKey(undefined);
    generation += 1;
    const current = runtime;
    runtime = undefined;
    await current?.stop();
  };

  const reconcile = async () => {
    const config = params.getConfig();
    if (closed || !config || !isEnabled(config)) {
      await stopRuntime();
      status = { state: "off" };
      return;
    }
    const settings = resolveSettings(config, params.getStateDir());
    if ("missing" in settings) {
      await stopRuntime();
      status = { state: "unconfigured", missing: settings.missing };
      return;
    }
    if (runtime && sameSettings(runtime.settings, settings)) {
      return;
    }
    await stopRuntime();
    try {
      source ??= await (params.admissionSource ?? defaultAdmissionSource)();
      const start =
        params.startRuntime ??
        (await import("../openclaw-id/tunnel-runtime.js")).startTunnelRuntime;
      // Subscribed before start so no pairing change between start and ready is missed.
      unsubscribe = source.onChange(resync);
      const mine = ++generation;
      status = { state: "on", tunnel: { state: "starting", restarts: 0 } };
      runtime = await start({
        settings,
        gatewayServer: params.getGatewayServer,
        // Nothing is admitted until the child reports its key and the first resync runs.
        membership: { seq, admitted: [] },
        boundEndpointKey: () => undefined,
        log: params.log,
        onStatus: (tunnel) => {
          if (generation === mine) {
            status = { state: "on", tunnel };
          }
        },
        profile: PAIRED_TUNNEL_PROFILE,
        onReady: (ready) => {
          if (generation !== mine) {
            return;
          }
          serverKey = ready.endpointKey;
          setPairedTunnelServerKey(ready.endpointKey);
          resync();
        },
      });
    } catch (error) {
      unsubscribe?.();
      unsubscribe = undefined;
      status = { state: "failed", reason: error instanceof Error ? error.message : String(error) };
      params.log.warn(`paired-tunnel: could not start relay access: ${status.reason}`);
    }
  };

  return {
    status: (): PairedTunnelStatus => status,
    /** The tunnel endpoint key setup codes name, once the child is ready. */
    serverKey: (): string | undefined => serverKey,
    /** Applies the current config: starts, restarts or stops the tunnel. */
    reconcileRuntimePolicy(): Promise<void> {
      return enqueue(reconcile);
    },
    /** Ends this Gateway's relay access for good. */
    stop(): Promise<void> {
      closed = true;
      return enqueue(async () => {
        await stopRuntime();
        status = { state: "off" };
      });
    },
  };
}

export type PairedTunnelService = ReturnType<typeof createPairedTunnelService>;
