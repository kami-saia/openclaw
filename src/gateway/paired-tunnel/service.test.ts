import { afterEach, describe, expect, it, vi } from "vitest";
import type { PairedDevice } from "../../infra/device-pairing.types.js";
import { getPairedTunnelServerKey } from "./peer-binding.js";
import { deriveBootstrapPeerKey, devicePeerKey } from "./peer-key.js";
import {
  CONSUMED_SETUP_CODE_GRACE_MS,
  createPairedTunnelService,
  resolvePairedTunnelAdmission,
  type PairedTunnelAdmissionSource,
} from "./service.js";

const SERVER_KEY = `iroh:${"ab".repeat(32)}`;
const RAW_A = Buffer.alloc(32, 1).toString("base64url");
const RAW_B = Buffer.alloc(32, 2).toString("base64url");

function device(publicKey: string, revoked = false): PairedDevice {
  return {
    deviceId: publicKey,
    publicKey,
    createdAtMs: 0,
    approvedAtMs: 0,
    tokens: {
      operator: {
        token: "t",
        role: "operator",
        scopes: [],
        createdAtMs: 0,
        ...(revoked ? { revokedAtMs: 1 } : {}),
      },
    },
  } as PairedDevice;
}

function harness(initial: {
  paired?: PairedDevice[];
  tokens?: { token: string; expiresAtMs: number }[];
}) {
  const state = { paired: initial.paired ?? [], tokens: initial.tokens ?? [] };
  const listeners = new Set<() => void>();
  const source: PairedTunnelAdmissionSource = {
    pairedDevices: async () => state.paired,
    liveBootstrapTokens: async () => state.tokens,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const pushes: Array<{ seq: number; admitted: string[] }> = [];
  const stop = vi.fn(async () => {});
  let ready: ((msg: { endpointKey: string }) => void) | undefined;
  let clock = 1_000;
  let config: { enabled?: boolean; relayUrl?: string; relayAccessBridge?: string } | undefined = {
    enabled: true,
    relayUrl: "https://relay.example",
  };
  const startRuntime = vi.fn(async (p: Parameters<NonNullable<StartArg>>[0]) => {
    ready = (msg) =>
      p.onReady({ type: "ready", keyCreated: false, relayUrl: "", directAddrs: [], ...msg });
    return {
      settings: p.settings,
      pushMembership: (seq: number, admitted: string[]) => pushes.push({ seq, admitted }),
      stop,
    };
  });
  const service = createPairedTunnelService({
    getConfig: () => config,
    getStateDir: () => "/state",
    getGatewayServer: () => undefined,
    log: { info: vi.fn(), warn: vi.fn() },
    admissionSource: async () => source,
    startRuntime: startRuntime as never,
    now: () => clock,
  });
  return {
    state,
    service,
    pushes,
    stop,
    startRuntime,
    listeners,
    setConfig: (next: typeof config) => {
      config = next;
    },
    setClock: (ms: number) => {
      clock = ms;
    },
    ready: async () => {
      ready?.({ endpointKey: SERVER_KEY });
      await vi.waitFor(() => expect(pushes.length).toBeGreaterThan(0));
    },
    change: () => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
type StartArg = Parameters<typeof createPairedTunnelService>[0]["startRuntime"];

afterEach(() => {
  vi.useRealTimers();
});

describe("resolvePairedTunnelAdmission", () => {
  it("admits paired devices with a live token and live setup codes only", async () => {
    const result = await resolvePairedTunnelAdmission({
      serverKey: SERVER_KEY,
      paired: [device(RAW_A), device(RAW_B, true), device("not-a-key")],
      tokens: [
        { token: "live", expiresAtMs: 5_000 },
        { token: "later", expiresAtMs: 9_000 },
        { token: "expired", expiresAtMs: 500 },
      ],
      nowMs: 1_000,
    });
    expect(new Set(result.admitted)).toEqual(
      new Set([
        devicePeerKey(RAW_A),
        await deriveBootstrapPeerKey("live", SERVER_KEY),
        await deriveBootstrapPeerKey("later", SERVER_KEY),
      ]),
    );
    expect(result.nextExpiryMs).toBe(5_000);
  });
});

describe("paired tunnel service", () => {
  it("stays off without config and reports a missing relay", async () => {
    const h = harness({});
    h.setConfig(undefined);
    await h.service.reconcileRuntimePolicy();
    expect(h.service.status()).toEqual({ state: "off" });
    h.setConfig({ enabled: true });
    await h.service.reconcileRuntimePolicy();
    expect(h.service.status()).toEqual({ state: "unconfigured", missing: ["relayUrl"] });
    expect(h.startRuntime).not.toHaveBeenCalled();
  });

  it("admits nothing until ready, then resyncs on ready and on pairing changes", async () => {
    const h = harness({ paired: [device(RAW_A)] });
    await h.service.reconcileRuntimePolicy();
    expect(h.startRuntime.mock.calls[0]?.[0].membership).toEqual({ seq: 0, admitted: [] });
    expect(h.startRuntime.mock.calls[0]?.[0].settings.forwardedProto).toBe("https");
    await h.ready();
    expect(h.service.serverKey()).toBe(SERVER_KEY);
    expect(getPairedTunnelServerKey()).toBe(SERVER_KEY);
    expect(h.pushes.at(-1)).toEqual({ seq: 1, admitted: [devicePeerKey(RAW_A)] });

    h.state.paired = [device(RAW_A, true)];
    h.change();
    await vi.waitFor(() => expect(h.pushes.at(-1)).toEqual({ seq: 2, admitted: [] }));
  });

  it("syncAdmission resolves only after a code issued before the call is admitted", async () => {
    const h = harness({});
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    h.state.tokens = [{ token: "qr", expiresAtMs: 5_000 }];
    await h.service.syncAdmission();
    expect(h.pushes.at(-1)?.admitted).toEqual([await deriveBootstrapPeerKey("qr", SERVER_KEY)]);
  });

  it("drops a setup code's key when it expires", async () => {
    vi.useFakeTimers();
    const h = harness({ tokens: [{ token: "qr", expiresAtMs: 2_000 }] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    expect(h.pushes.at(-1)?.admitted).toEqual([await deriveBootstrapPeerKey("qr", SERVER_KEY)]);
    h.setClock(2_001);
    h.state.tokens = [];
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.pushes.at(-1)?.admitted).toEqual([]);
  });

  it("keeps the previous set when admission cannot be read", async () => {
    const h = harness({ paired: [device(RAW_A)] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    const before = h.pushes.length;
    h.state.paired = null as never;
    h.change();
    await h.service.reconcileRuntimePolicy();
    expect(h.pushes.length).toBe(before);
  });

  it("retries with backoff after a failed read, then applies the new set", async () => {
    vi.useFakeTimers();
    const h = harness({ paired: [device(RAW_A)] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    const before = h.pushes.length;
    h.state.paired = null as never;
    h.change();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.pushes.length).toBe(before);
    h.state.paired = [device(RAW_B)];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.pushes.at(-1)?.admitted).toEqual([devicePeerKey(RAW_B)]);
    await h.service.stop();
  });

  it("keeps a consumed setup code's key through the grace window only", async () => {
    vi.useFakeTimers();
    const h = harness({ tokens: [{ token: "qr", expiresAtMs: 600_000 }] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    const boot = await deriveBootstrapPeerKey("qr", SERVER_KEY);
    expect(h.pushes.at(-1)?.admitted).toEqual([boot]);
    // Consume: the code row is gone and the device is now paired.
    h.state.tokens = [];
    h.state.paired = [device(RAW_A)];
    h.change();
    await vi.advanceTimersByTimeAsync(0);
    expect(new Set(h.pushes.at(-1)?.admitted)).toEqual(new Set([boot, devicePeerKey(RAW_A)]));
    // An unrelated change inside the window must not restart the grace.
    h.setClock(1_000 + CONSUMED_SETUP_CODE_GRACE_MS / 2);
    h.change();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.pushes.at(-1)?.admitted).toContain(boot);
    h.setClock(1_000 + CONSUMED_SETUP_CODE_GRACE_MS + 1);
    await vi.advanceTimersByTimeAsync(CONSUMED_SETUP_CODE_GRACE_MS);
    expect(h.pushes.at(-1)?.admitted).toEqual([devicePeerKey(RAW_A)]);
    await h.service.stop();
  });

  it("gives no grace to a setup code that expired", async () => {
    vi.useFakeTimers();
    const h = harness({ tokens: [{ token: "qr", expiresAtMs: 2_000 }] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    h.setClock(2_001);
    h.state.tokens = [];
    h.change();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.pushes.at(-1)?.admitted).toEqual([]);
    await h.service.stop();
  });

  it("revokes a device at once even while a setup code is in grace", async () => {
    vi.useFakeTimers();
    const h = harness({ paired: [device(RAW_A)], tokens: [{ token: "qr", expiresAtMs: 600_000 }] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    h.state.tokens = [];
    h.state.paired = [device(RAW_A, true)];
    h.change();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.pushes.at(-1)?.admitted).toEqual([await deriveBootstrapPeerKey("qr", SERVER_KEY)]);
    await h.service.stop();
  });

  it("clears the server key, unsubscribes and stops the runtime on stop", async () => {
    const h = harness({ paired: [device(RAW_A)] });
    await h.service.reconcileRuntimePolicy();
    await h.ready();
    await h.service.stop();
    expect(h.stop).toHaveBeenCalledTimes(1);
    expect(h.service.serverKey()).toBeUndefined();
    expect(getPairedTunnelServerKey()).toBeUndefined();
    expect(h.listeners.size).toBe(0);
    expect(h.service.status()).toEqual({ state: "off" });
  });

  it("lets the relay serve its own key and the admitted set, nothing after stop", async () => {
    const h = harness({ paired: [device(RAW_A), device(RAW_B, true)] });
    await h.service.reconcileRuntimePolicy();
    expect(h.service.isRelayPeerAdmitted(devicePeerKey(RAW_A)!)).toBe(false);
    await h.ready();
    expect(h.service.isRelayPeerAdmitted(SERVER_KEY)).toBe(true);
    expect(h.service.isRelayPeerAdmitted(devicePeerKey(RAW_A)!)).toBe(true);
    expect(h.service.isRelayPeerAdmitted(devicePeerKey(RAW_B)!)).toBe(false);

    h.state.paired = [device(RAW_A, true)];
    h.change();
    await vi.waitFor(() => expect(h.pushes.at(-1)?.admitted).toEqual([]));
    expect(h.service.isRelayPeerAdmitted(devicePeerKey(RAW_A)!)).toBe(false);

    await h.service.stop();
    expect(h.service.isRelayPeerAdmitted(SERVER_KEY)).toBe(false);
  });

  it("runs the access-check listener only while enabled, on the configured port", async () => {
    const opened: number[] = [];
    const closed: number[] = [];
    let admittedBy: ((key: string) => boolean) | undefined;
    let config: { enabled?: boolean; relayUrl?: string; relayAccessPort?: number } = {
      enabled: true,
      relayUrl: "https://relay.example",
      relayAccessPort: 18798,
    };
    const service = createPairedTunnelService({
      getConfig: () => config,
      getStateDir: () => "/state",
      getGatewayServer: () => undefined,
      log: { info: vi.fn(), warn: vi.fn() },
      admissionSource: async () => ({
        pairedDevices: async () => [],
        liveBootstrapTokens: async () => [],
        onChange: () => () => {},
      }),
      startRuntime: (async (p: Parameters<NonNullable<StartArg>>[0]) => ({
        settings: p.settings,
        pushMembership: () => {},
        stop: async () => {},
      })) as never,
      startRelayAccessListener: async ({ port, service: svc }) => {
        opened.push(port);
        admittedBy = (key) => svc.isRelayPeerAdmitted(key);
        return { port, close: async () => void closed.push(port) };
      },
    });
    await service.reconcileRuntimePolicy();
    expect(opened).toEqual([18798]);
    expect(admittedBy?.(SERVER_KEY)).toBe(false);

    await service.reconcileRuntimePolicy();
    expect(opened).toEqual([18798]);

    config = { ...config, relayAccessPort: 18797 };
    await service.reconcileRuntimePolicy();
    expect([opened, closed]).toEqual([[18798, 18797], [18798]]);

    config = { ...config, enabled: false };
    await service.reconcileRuntimePolicy();
    expect(closed).toEqual([18798, 18797]);

    config = { ...config, enabled: true };
    await service.reconcileRuntimePolicy();
    await service.stop();
    expect(closed).toEqual([18798, 18797, 18797]);
  });

  it("retries a failed listener bind on the next reconcile", async () => {
    let attempts = 0;
    const service = createPairedTunnelService({
      getConfig: () => ({ enabled: true, relayUrl: "https://relay.example", relayAccessPort: 1 }),
      getStateDir: () => "/state",
      getGatewayServer: () => undefined,
      log: { info: vi.fn(), warn: vi.fn() },
      admissionSource: async () => ({
        pairedDevices: async () => [],
        liveBootstrapTokens: async () => [],
        onChange: () => () => {},
      }),
      startRuntime: (async (p: Parameters<NonNullable<StartArg>>[0]) => ({
        settings: p.settings,
        pushMembership: () => {},
        stop: async () => {},
      })) as never,
      startRelayAccessListener: async ({ port }) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("EADDRINUSE");
        }
        return { port, close: async () => {} };
      },
    });
    await service.reconcileRuntimePolicy();
    await service.reconcileRuntimePolicy();
    expect(attempts).toBe(2);
    expect(service.status()).toMatchObject({ state: "on" });
    await service.stop();
  });

  it("restarts on relay change and ignores the old runtime's ready", async () => {
    const h = harness({});
    await h.service.reconcileRuntimePolicy();
    const firstReady = h.startRuntime.mock.calls[0]![0].onReady;
    h.setConfig({ enabled: true, relayUrl: "https://other.example" });
    await h.service.reconcileRuntimePolicy();
    expect(h.startRuntime).toHaveBeenCalledTimes(2);
    expect(h.stop).toHaveBeenCalledTimes(1);
    firstReady({
      type: "ready",
      keyCreated: false,
      endpointKey: "iroh:stale",
      relayUrl: "",
      directAddrs: [],
    });
    expect(h.service.serverKey()).toBeUndefined();
    await h.service.stop();
  });

  it("passes the relay access bridge as bare hex and restarts when it changes", async () => {
    const hex = "ab".repeat(32);
    const h = harness({});
    h.setConfig({
      enabled: true,
      relayUrl: "https://relay.example",
      relayAccessBridge: `iroh:${hex}`,
    });
    await h.service.reconcileRuntimePolicy();
    expect(h.startRuntime.mock.calls[0]?.[0].settings.relayAccessBridge).toBe(hex);
    await h.service.reconcileRuntimePolicy();
    expect(h.startRuntime).toHaveBeenCalledTimes(1);
    h.setConfig({ enabled: true, relayUrl: "https://relay.example" });
    await h.service.reconcileRuntimePolicy();
    expect(h.startRuntime).toHaveBeenCalledTimes(2);
    expect(h.startRuntime.mock.calls[1]?.[0].settings.relayAccessBridge).toBeUndefined();
    await h.service.stop();
  });
});
