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
import type { RelayAccessService } from "./relay-access-http.js";
import type { RelayAccessListener } from "./relay-access-listener.js";

export type PairedTunnelStatus =
  | { state: "off" }
  | { state: "unconfigured"; missing: Array<keyof GatewayPairedTunnelConfig> }
  | { state: "failed"; reason: string }
  | { state: "on"; tunnel: TunnelSupervisorStatus };

/** Longest delay Node timers accept; a later expiry re-arms when this fires. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * How long a setup code's key stays admitted after the code is consumed. The
 * consume commits before hello-ok (which carries the device token) is written,
 * so dropping the key at once could close the redeeming tunnel mid-handshake.
 * The key carries no credential once consumed: the code no longer verifies and
 * device tokens bind to the device's own key. Revocation never waits on this.
 */
export const CONSUMED_SETUP_CODE_GRACE_MS = 30_000;

/** Retry delays after admission cannot be read; the last one repeats. */
const RESYNC_RETRY_MS = [1_000, 5_000, 30_000] as const;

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

type StartRelayAccessListener = (params: {
  port: number;
  service: RelayAccessService;
  onError?: (error: Error) => void;
}) => Promise<RelayAccessListener>;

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
  return {
    stateDir,
    relayUrl: config.relayUrl,
    forwardedProto: "https",
    ...(config.relayAccessBridge
      ? { relayAccessBridge: config.relayAccessBridge.replace(/^iroh:/, "") }
      : {}),
  };
}

function sameSettings(a: TunnelRuntimeSettings, b: TunnelRuntimeSettings): boolean {
  return (
    a.stateDir === b.stateDir &&
    a.relayUrl === b.relayUrl &&
    a.forwardedProto === b.forwardedProto &&
    a.relayAccessBridge === b.relayAccessBridge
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
  /** Setup-code keys still in their post-consume grace, by grace end. */
  graceUntil?: ReadonlyMap<string, number>;
}): Promise<{
  admitted: string[];
  nextExpiryMs: number | undefined;
  /** Live setup-code keys, by code expiry. */
  bootstrapKeys: Map<string, number>;
}> {
  const admitted = new Set<string>();
  const bootstrapKeys = new Map<string, number>();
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
    const key = await deriveBootstrapPeerKey(live.token, params.serverKey);
    admitted.add(key);
    bootstrapKeys.set(key, live.expiresAtMs);
    nextExpiryMs =
      nextExpiryMs === undefined ? live.expiresAtMs : Math.min(nextExpiryMs, live.expiresAtMs);
  }
  for (const [key, until] of params.graceUntil ?? []) {
    if (until >= params.nowMs) {
      admitted.add(key);
      nextExpiryMs = nextExpiryMs === undefined ? until : Math.min(nextExpiryMs, until);
    }
  }
  return { admitted: [...admitted].toSorted(), nextExpiryMs, bootstrapKeys };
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
  startRelayAccessListener?: StartRelayAccessListener;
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
  // Setup-code keys seen on the last resync (by code expiry) and those in grace.
  let lastBootstrapKeys = new Map<string, number>();
  let graceUntil = new Map<string, number>();
  let retryAttempt = 0;
  // The set last pushed to the tunnel child, mirrored for the relay access check.
  let admittedKeys = new Set<string>();
  // Loopback listener for a remote relay's access check, while configured.
  let accessListener: { configuredPort: number; listener: RelayAccessListener } | undefined;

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
      const nowMs = now();
      const { bootstrapKeys } = await resolvePairedTunnelAdmission({
        serverKey: key,
        paired: [],
        tokens,
        nowMs,
      });
      // A key that vanished before its code expired was consumed: give it grace.
      const nextGrace = new Map([...graceUntil].filter(([, until]) => until >= nowMs));
      for (const [peerKey, expiresAtMs] of lastBootstrapKeys) {
        if (!bootstrapKeys.has(peerKey) && expiresAtMs >= nowMs && !nextGrace.has(peerKey)) {
          nextGrace.set(peerKey, nowMs + CONSUMED_SETUP_CODE_GRACE_MS);
        }
      }
      const { admitted, nextExpiryMs } = await resolvePairedTunnelAdmission({
        serverKey: key,
        paired,
        tokens,
        nowMs,
        graceUntil: nextGrace,
      });
      // A stop or restart while reading leaves this result stale.
      if (runtime !== current || serverKey !== key) {
        return;
      }
      lastBootstrapKeys = bootstrapKeys;
      graceUntil = nextGrace;
      retryAttempt = 0;
      seq += 1;
      admittedKeys = new Set(admitted);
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
      // The previous set stays (a transient read error must not drop every
      // device) and a bounded backoff retries until a read succeeds.
      const delay = RESYNC_RETRY_MS[Math.min(retryAttempt, RESYNC_RETRY_MS.length - 1)];
      retryAttempt += 1;
      params.log.warn(
        `paired-tunnel: could not refresh admitted devices, retrying in ${delay}ms: ${String(error)}`,
      );
      if (runtime === current && serverKey === key && !closed) {
        expiryTimer = setTimeout(resync, delay);
        expiryTimer.unref?.();
      }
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
    lastBootstrapKeys = new Map();
    graceUntil = new Map();
    admittedKeys = new Set();
    retryAttempt = 0;
    generation += 1;
    const current = runtime;
    runtime = undefined;
    await current?.stop();
  };

  const closeAccessListener = async () => {
    const current = accessListener;
    accessListener = undefined;
    await current?.listener.close();
  };

  /** Keeps the access-check listener on the configured port while enabled. */
  const reconcileAccessListener = async (port: number | undefined) => {
    // A failed bind leaves nothing here, so the next reconcile retries it.
    if (accessListener && accessListener.configuredPort === port) {
      return;
    }
    await closeAccessListener();
    if (port === undefined) {
      return;
    }
    try {
      const start =
        params.startRelayAccessListener ??
        (await import("./relay-access-listener.js")).startRelayAccessListener;
      accessListener = {
        configuredPort: port,
        listener: await start({
          port,
          service,
          onError: (error) =>
            params.log.warn(`paired-tunnel: relay access listener error: ${String(error)}`),
        }),
      };
      params.log.info(`paired-tunnel: relay access check listening on 127.0.0.1:${port}`);
    } catch (error) {
      params.log.warn(
        `paired-tunnel: could not listen for relay access checks on 127.0.0.1:${port}: ${String(error)}`,
      );
    }
  };

  const reconcile = async () => {
    const config = params.getConfig();
    if (closed || !config || !isEnabled(config)) {
      await closeAccessListener();
      await stopRuntime();
      status = { state: "off" };
      return;
    }
    const settings = resolveSettings(config, params.getStateDir());
    if ("missing" in settings) {
      await closeAccessListener();
      await stopRuntime();
      status = { state: "unconfigured", missing: settings.missing };
      return;
    }
    await reconcileAccessListener(config.relayAccessPort);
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
      await closeAccessListener();
      status = { state: "failed", reason: error instanceof Error ? error.message : String(error) };
      params.log.warn(`paired-tunnel: could not start relay access: ${status.reason}`);
    }
  };

  const service = {
    status: (): PairedTunnelStatus => status,
    /** The tunnel endpoint key setup codes name, once the child is ready. */
    serverKey: (): string | undefined => serverKey,
    /**
     * Whether the relay may serve `peerKey` (`iroh:<hex>`): this Gateway's own
     * tunnel endpoint or a key the tunnel currently admits. Same set, same
     * moment, so revoking a device also ends its use of the relay.
     */
    isRelayPeerAdmitted(peerKey: string): boolean {
      return runtime !== undefined && (peerKey === serverKey || admittedKeys.has(peerKey));
    },
    /**
     * Resolves once the tunnel admits the pairing state as of this call, so a
     * setup code is dialable by the time it is shown.
     */
    syncAdmission(): Promise<void> {
      resync();
      return queue.catch(() => undefined);
    },
    /** Applies the current config: starts, restarts or stops the tunnel. */
    reconcileRuntimePolicy(): Promise<void> {
      return enqueue(reconcile);
    },
    /** Ends this Gateway's relay access for good. */
    stop(): Promise<void> {
      closed = true;
      return enqueue(async () => {
        await closeAccessListener();
        await stopRuntime();
        status = { state: "off" };
      });
    },
  };
  return service;
}

export type PairedTunnelService = ReturnType<typeof createPairedTunnelService>;
