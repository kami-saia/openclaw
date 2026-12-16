import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "../../packages/gateway-client/src/websocket.js";
import {
  decodeWsMessage,
  encodeHead,
  encodeWsMessage,
  parseRequestHead,
} from "../../packages/openclaw-id-protocol/src/index.js";
import {
  resolveNodeGatewayOptions,
  resolveNodePairGatewayPayload,
} from "../cli/node-cli/gateway-options.js";
import { GatewayClient } from "../gateway/client.js";
import * as addon from "../gateway/openclaw-id/tunnel-child/addon.js";
import { FrameReader } from "../gateway/openclaw-id/tunnel-child/frames.js";
import { deriveBootstrapPeerKey, devicePeerKey } from "../gateway/paired-tunnel/peer-key.js";
import {
  clearOriginDeviceToken,
  loadOriginDeviceToken,
  storeOriginDeviceToken,
} from "../infra/device-auth-store.js";
import { formatGatewayCandidateUrl } from "./gateway-candidate-connection.js";
import {
  normalizePairedTunnelRelayUrl,
  parseSavedNodeHostPairedTunnelTarget,
  sameNodeHostPairedTunnelPin,
} from "./paired-tunnel-target.js";
import {
  extractDeviceIdentityEd25519Seed,
  startNodePairedTunnelTransport,
  type NodePairedTunnelTransport,
} from "./paired-tunnel-transport.js";

const SERVER_KEY = "iroh:" + "ab".repeat(32);
const OTHER_SERVER_KEY = "iroh:" + "cd".repeat(32);
const RELAY_URL = "https://relay.example.test/";

function createIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    deviceId: "dev-1",
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

function makeFakeStreamPair(
  onHead: (
    head: ReturnType<typeof parseRequestHead>,
    send: (buf: Buffer) => void,
    end: () => void,
  ) => void,
) {
  const toClient: Array<Buffer | null> = [];
  let waitClient: (() => void) | undefined;
  const pushToClient = (chunk: Buffer | null) => {
    toClient.push(chunk);
    waitClient?.();
    waitClient = undefined;
  };

  const fromClient: Array<Buffer | null> = [];
  let waitServer: (() => void) | undefined;
  const pushFromClient = (chunk: Buffer | null) => {
    fromClient.push(chunk);
    waitServer?.();
    waitServer = undefined;
  };

  const serverRecv = {
    async read(): Promise<Buffer | null> {
      while (fromClient.length === 0) {
        await new Promise<void>((resolve) => {
          waitServer = resolve;
        });
      }
      return fromClient.shift() ?? null;
    },
    async stop() {},
  };

  const clientSend = {
    async write(buf: Buffer) {
      pushFromClient(Buffer.from(buf));
    },
    async finish() {
      pushFromClient(null);
    },
    async reset() {
      pushFromClient(null);
    },
  };

  const clientRecv = {
    async read(): Promise<Buffer | null> {
      while (toClient.length === 0) {
        await new Promise<void>((resolve) => {
          waitClient = resolve;
        });
      }
      return toClient.shift() ?? null;
    },
    async stop() {},
  };

  void (async () => {
    const reader = new FrameReader(serverRecv as never);
    const first = await reader.next();
    if (!first) {
      pushToClient(null);
      return;
    }
    const head = parseRequestHead(first);
    if (head.kind === "ws") {
      onHead(
        head,
        (buf) => pushToClient(buf),
        () => pushToClient(null),
      );
      for (let frame = await reader.next(); frame !== null; frame = await reader.next()) {
        const msg = decodeWsMessage(frame);
        if (msg.op === "close") {
          writeRawFrame(
            pushToClient,
            encodeWsMessage({ op: "close", code: msg.code ?? 1000, reason: msg.reason }),
          );
          pushToClient(null);
          return;
        }
        // Echo WS payloads back so the test proves full duplex framing.
        writeRawFrame(pushToClient, encodeWsMessage({ op: msg.op, data: msg.data }));
      }
      pushToClient(null);
    } else {
      onHead(
        head,
        (buf) => pushToClient(buf),
        () => pushToClient(null),
      );
    }
  })();

  return { send: clientSend, recv: clientRecv };
}

function writeRawFrame(push: (buf: Buffer) => void, payload: Uint8Array) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  push(Buffer.concat([len, payload]));
}

describe("node-host paired-tunnel transport", () => {
  const transports: NodePairedTunnelTransport[] = [];

  afterEach(async () => {
    while (transports.length > 0) {
      await transports
        .pop()
        ?.close()
        .catch(() => {});
    }
    vi.restoreAllMocks();
  });

  it("extracts the Ed25519 seed matching devicePeerKey and rejects mismatched keys", async () => {
    const id1 = createIdentity();
    const id2 = createIdentity();
    const { seed, peerKey } = await extractDeviceIdentityEd25519Seed(id1);
    expect(seed.length).toBe(32);
    expect(peerKey).toBe(devicePeerKey(id1.publicKeyPem));
    await expect(
      extractDeviceIdentityEd25519Seed({
        publicKeyPem: id2.publicKeyPem,
        privateKeyPem: id1.privateKeyPem,
      }),
    ).rejects.toThrow("does not match public key");
  });

  it("guards loopback TCP bridge on HTTP + WS, strips capability token, and promotes bootstrap -> device identity on same URL", async () => {
    const identity = createIdentity();
    const bootstrapToken = "boot-tok-0123456789";
    const expectedBootstrapKey = await deriveBootstrapPeerKey(bootstrapToken, SERVER_KEY);
    const expectedDeviceKey = devicePeerKey(identity.publicKeyPem)!;

    const boundPeerKeys: string[] = [];
    const openedStreams: Array<{ peerKey: string; kind: string; path: string }> = [];
    const closeTriggers: Array<(close: { code: number; reason: string }) => void> = [];

    vi.spyOn(addon, "loadIrohBinding").mockReturnValue({
      bind: async (opts: { secretKey: Buffer }) => {
        const { ed25519SignerFromSeed, formatIrohEndpointKey } =
          await import("../../packages/openclaw-id-protocol/src/index.js");
        const signer = await ed25519SignerFromSeed(opts.secretKey);
        const idHex = Buffer.from(signer.publicKey).toString("hex");
        const peerKey = formatIrohEndpointKey(signer.publicKey);
        boundPeerKeys.push(peerKey);
        return {
          id: () => idHex,
          homeRelayStatus: () => [],
          close: async () => {},
          connect: async (remoteId: string) => {
            expect(remoteId).toBe(SERVER_KEY.slice(5));
            let resolveClosed!: (value: { code: number; reason: string }) => void;
            const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
              resolveClosed = resolve;
            });
            closeTriggers.push(resolveClosed);
            return {
              remoteId: () => remoteId,
              pathKind: () => "relay",
              closed: () => closedPromise,
              close: () => resolveClosed({ code: 0, reason: "closed" }),
              openBi: async () =>
                makeFakeStreamPair((head, send, end) => {
                  openedStreams.push({ peerKey, kind: head.kind, path: head.path });
                  if (head.kind === "ws") {
                    writeRawFrame(send, encodeHead({ status: 101, protocol: null }));
                  } else {
                    writeRawFrame(
                      send,
                      encodeHead({
                        status: 200,
                        headers: [
                          ["x-peer", peerKey],
                          ["x-path", head.path],
                        ],
                      }),
                    );
                    writeRawFrame(send, Buffer.from("ok:" + head.path));
                    end();
                  }
                }),
            };
          },
        } as never;
      },
    } as never);

    const onTerminal = vi.fn();
    const transport = await startNodePairedTunnelTransport({
      target: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
      deviceIdentity: identity,
      bootstrapToken,
      contextPath: "/gw",
      bridgeMode: "loopback-tcp",
      onTerminal,
    });
    transports.push(transport);

    expect(transport.mode()).toBe("bootstrap");
    expect(transport.peerKey()).toBe(expectedBootstrapKey);
    expect(boundPeerKeys).toEqual([expectedBootstrapKey]);

    const parsedUrl = new URL(transport.url);
    const [tokenSeg] = parsedUrl.pathname.slice(1).split("/");
    expect(tokenSeg).toBeTruthy();
    expect(
      transport.formatDiagnostic("failed at " + transport.url + " tok=" + tokenSeg),
    ).not.toContain(tokenSeg!);

    // 1. Unauthorized HTTP & WS attempts must return 403 and open ZERO upstream streams.
    const unauthHttpStatus = await new Promise<number>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${parsedUrl.port}/wrong-token/gw/health`, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
    });
    expect(unauthHttpStatus).toBe(403);

    const unauthWsFailed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${parsedUrl.port}/wrong-token/gw`);
      ws.once("unexpected-response", (_req, res) => {
        expect(res.statusCode).toBe(403);
        resolve(true);
      });
      ws.once("error", () => resolve(true));
      ws.once("open", () => {
        ws.close();
        resolve(false);
      });
    });
    expect(unauthWsFailed).toBe(true);
    expect(openedStreams).toHaveLength(0);

    // 2. Authorized WS connects on bootstrap generation, then promoteToDeviceIdentity() closes it (1012)
    // and switches the exact same bridge URL to the permanent device-identity generation.
    const bootWs = new WebSocket(transport.url);
    await once(bootWs, "open");
    const bootClosed = once(bootWs, "close");

    await transport.promoteToDeviceIdentity();
    const [closeCode] = (await bootClosed) as [number, Buffer];
    expect(closeCode).toBe(1012);
    expect(transport.mode()).toBe("device");
    expect(transport.peerKey()).toBe(expectedDeviceKey);
    expect(boundPeerKeys).toEqual([expectedBootstrapKey, expectedDeviceKey]);

    // Late revoked/not_a_member close from retired bootstrap generation must NOT fire onTerminal.
    closeTriggers[0]?.({ code: 4403, reason: "bootstrap expired" });
    expect(onTerminal).not.toHaveBeenCalled();

    // 3. Subsequent WS and worker HTTP requests on the SAME bridge URL use the permanent device key
    // and preserve gateway contextPath + query string after stripping only the capability segment.
    const permWs = new WebSocket(transport.url);
    await once(permWs, "open");
    permWs.send("hello-permanent");
    const [echoed] = (await once(permWs, "message")) as [Buffer];
    expect(echoed.toString()).toBe("hello-permanent");
    permWs.close();

    const httpResult = await new Promise<{
      status: number;
      peer?: string;
      path?: string;
      body: string;
    }>((resolve, reject) => {
      const httpBase = transport.url.replace(/^ws:/, "http:");
      const req = http.get(`${httpBase}/worker/transfer?chunk=2`, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            peer: String(res.headers["x-peer"] ?? ""),
            path: String(res.headers["x-path"] ?? ""),
            body: Buffer.concat(chunks).toString(),
          }),
        );
      });
      req.on("error", reject);
    });
    expect(httpResult).toEqual({
      status: 200,
      peer: expectedDeviceKey,
      path: "/gw/worker/transfer?chunk=2",
      body: "ok:/gw/worker/transfer?chunk=2",
    });

    expect(openedStreams).toEqual([
      { peerKey: expectedBootstrapKey, kind: "ws", path: "/gw" },
      { peerKey: expectedDeviceKey, kind: "ws", path: "/gw" },
      { peerKey: expectedDeviceKey, kind: "http", path: "/gw/worker/transfer?chunk=2" },
    ]);
  });

  it("validates targets, scopes URLs by pinned serverKey, and resolves CLI/QR relay options strictly", () => {
    expect(() => normalizePairedTunnelRelayUrl("https://u:p@relay.example/")).toThrow(
      "credentials",
    );
    expect(() => normalizePairedTunnelRelayUrl("https://relay.example/#frag")).toThrow("fragment");
    expect(() => normalizePairedTunnelRelayUrl("http://relay.example/")).toThrow("https");
    expect(normalizePairedTunnelRelayUrl("http://127.0.0.1:3340/")).toBe("http://127.0.0.1:3340/");
    expect(
      sameNodeHostPairedTunnelPin(
        parseSavedNodeHostPairedTunnelTarget({
          relayUrl: "https://a.example/",
          serverKey: SERVER_KEY,
        }),
        parseSavedNodeHostPairedTunnelTarget({
          relayUrl: "https://b.example/",
          serverKey: SERVER_KEY,
        }),
      ),
    ).toBe(true);
    expect(
      sameNodeHostPairedTunnelPin(
        { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
        { relayUrl: RELAY_URL, serverKey: OTHER_SERVER_KEY },
      ),
    ).toBe(false);

    // Scope URL uses pinned serverKey (not 127.0.0.1:18789).
    const scopeUrl = formatGatewayCandidateUrl({
      kind: "paired-tunnel",
      pairedTunnel: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
      contextPath: "/gw",
    });
    expect(scopeUrl).toBe(`paired-tunnel://${SERVER_KEY.slice(5)}/gw`);

    // Explicit relay flags require both and reject direct host conflicts.
    expect(() => resolveNodeGatewayOptions({ relayUrl: RELAY_URL }, null)).toThrow("together");
    expect(() =>
      resolveNodeGatewayOptions(
        { relayUrl: RELAY_URL, relayServerKey: SERVER_KEY, host: "10.0.0.1" },
        null,
      ),
    ).toThrow("cannot be combined");

    // Loopback-only QR payload with relay auto-selects paired-tunnel and preserves contextPath.
    const loopbackPair = resolveNodePairGatewayPayload({
      url: "ws://127.0.0.1:18789/openclaw-gw",
      bootstrapToken: "tok",
      relay: { url: RELAY_URL, pk: SERVER_KEY },
    });
    const autoResolved = resolveNodeGatewayOptions({}, null, loopbackPair);
    expect(autoResolved.gatewayTarget).toEqual({
      kind: "paired-tunnel",
      pairedTunnel: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
      contextPath: "/openclaw-gw",
    });
    expect(autoResolved.gatewayCandidates).toBeUndefined();

    // Routable QR payload keeps direct candidates unless --relay is explicitly passed.
    const routablePair = resolveNodePairGatewayPayload({
      url: "wss://gw.example.test/openclaw-gw",
      bootstrapToken: "tok",
      relay: { url: RELAY_URL, pk: SERVER_KEY },
    });
    expect(resolveNodeGatewayOptions({}, null, routablePair).gatewayTarget).toBeUndefined();
    expect(resolveNodeGatewayOptions({ relay: true }, null, routablePair).gatewayTarget).toEqual({
      kind: "paired-tunnel",
      pairedTunnel: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
      contextPath: "/openclaw-gw",
    });

    // Conflicting explicit --relay-server-key vs QR relay key is rejected.
    expect(() =>
      resolveNodeGatewayOptions(
        { relayUrl: RELAY_URL, relayServerKey: OTHER_SERVER_KEY },
        null,
        routablePair,
      ),
    ).toThrow("conflicts");
  });

  it("real GatewayClient holds bootstrap hello across a completed device HTTP request and delayed close, emitting ready (and stopAfterFirstConnect) only on the second device-authenticated WS hello", async () => {
    const identity = createIdentity();
    const bootstrapToken = "boot-real-client-987654";
    const expectedBootstrapKey = await deriveBootstrapPeerKey(bootstrapToken, SERVER_KEY);
    const expectedDeviceKey = devicePeerKey(identity.publicKeyPem)!;
    const scope = "paired-tunnel://" + SERVER_KEY.slice(5);
    const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-pt-realgc-"));
    const testEnv = { ...process.env, OPENCLAW_STATE_DIR: tmpStateDir };

    const seenHandshakes: Array<{
      peerKey: string;
      bootstrapToken?: string;
      deviceToken?: string;
    }> = [];

    vi.spyOn(addon, "loadIrohBinding").mockReturnValue({
      bind: async (opts: { secretKey: Buffer }) => {
        const { ed25519SignerFromSeed, formatIrohEndpointKey } =
          await import("../../packages/openclaw-id-protocol/src/index.js");
        const signer = await ed25519SignerFromSeed(opts.secretKey);
        const idHex = Buffer.from(signer.publicKey).toString("hex");
        const peerKey = formatIrohEndpointKey(signer.publicKey);
        return {
          id: () => idHex,
          homeRelayStatus: () => [],
          close: async () => {},
          connect: async (remoteId: string) => {
            let resolveClosed!: (value: { code: number; reason: string }) => void;
            const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
              resolveClosed = resolve;
            });
            return {
              remoteId: () => remoteId,
              pathKind: () => "relay",
              closed: () => closedPromise,
              close: () => resolveClosed({ code: 0, reason: "closed" }),
              openBi: async () => {
                // Speak real OpenClaw WS challenge/connect/hello-ok over the iroh stream.
                const toClient: Array<Buffer | null> = [];
                let waitClient: (() => void) | undefined;
                const pushToClient = (chunk: Buffer | null) => {
                  toClient.push(chunk);
                  waitClient?.();
                  waitClient = undefined;
                };
                const fromClient: Array<Buffer | null> = [];
                let waitServer: (() => void) | undefined;
                const pushFromClient = (chunk: Buffer | null) => {
                  fromClient.push(chunk);
                  waitServer?.();
                  waitServer = undefined;
                };
                const serverRecv = {
                  async read(): Promise<Buffer | null> {
                    while (fromClient.length === 0) {
                      await new Promise<void>((resolve) => {
                        waitServer = resolve;
                      });
                    }
                    return fromClient.shift() ?? null;
                  },
                  async stop() {},
                };
                void (async () => {
                  const reader = new FrameReader(serverRecv as never);
                  const first = await reader.next();
                  if (!first) {
                    pushToClient(null);
                    return;
                  }
                  const reqHead = parseRequestHead(first);
                  if (reqHead.kind === "http") {
                    writeRawFrame(
                      pushToClient,
                      encodeHead({
                        status: 200,
                        headers: [
                          ["content-type", "text/plain"],
                          ["x-iroh-peer-key", peerKey],
                        ],
                      }),
                    );
                    writeRawFrame(pushToClient, Buffer.from("device-http-ok", "utf8"));
                    pushToClient(null);
                    return;
                  }
                  writeRawFrame(pushToClient, encodeHead({ status: 101, protocol: null }));
                  // Send connect.challenge event
                  const challenge = JSON.stringify({
                    type: "event",
                    event: "connect.challenge",
                    payload: { nonce: "nonce-1", ts: Date.now() },
                  });
                  writeRawFrame(
                    pushToClient,
                    encodeWsMessage({ op: "text", data: Buffer.from(challenge, "utf8") }),
                  );
                  for (
                    let frame = await reader.next();
                    frame !== null;
                    frame = await reader.next()
                  ) {
                    const msg = decodeWsMessage(frame);
                    if (msg.op === "close") {
                      // Delay server close echo slightly on bootstrap to test delayed close race.
                      if (peerKey === expectedBootstrapKey) {
                        await new Promise<void>((r) => {
                          setTimeout(r, 120);
                        });
                      }
                      writeRawFrame(
                        pushToClient,
                        encodeWsMessage({
                          op: "close",
                          code: msg.code ?? 1000,
                          reason: msg.reason,
                        }),
                      );
                      pushToClient(null);
                      return;
                    }
                    const req = JSON.parse(Buffer.from(msg.data).toString("utf8")) as {
                      type: string;
                      id: string;
                      method: string;
                      params?: {
                        auth?: { bootstrapToken?: string; deviceToken?: string };
                      };
                    };
                    if (req.type === "req" && req.method === "connect") {
                      seenHandshakes.push({
                        peerKey,
                        bootstrapToken: req.params?.auth?.bootstrapToken,
                        deviceToken: req.params?.auth?.deviceToken,
                      });
                      const hello = JSON.stringify({
                        type: "res",
                        id: req.id,
                        ok: true,
                        payload: {
                          type: "hello-ok",
                          protocol: 4,
                          policy: { tickIntervalMs: 30_000 },
                          features: { methods: [], events: [], capabilities: [] },
                          auth: {
                            deviceToken: "issued-node-token-xyz",
                            role: "node",
                            scopes: [],
                          },
                        },
                      });
                      writeRawFrame(
                        pushToClient,
                        encodeWsMessage({ op: "text", data: Buffer.from(hello, "utf8") }),
                      );
                    }
                  }
                  pushToClient(null);
                })();
                return {
                  send: {
                    async write(buf: Buffer) {
                      pushFromClient(Buffer.from(buf));
                    },
                    async finish() {
                      pushFromClient(null);
                    },
                    async reset() {
                      pushFromClient(null);
                    },
                  },
                  recv: {
                    async read(): Promise<Buffer | null> {
                      while (toClient.length === 0) {
                        await new Promise<void>((resolve) => {
                          waitClient = resolve;
                        });
                      }
                      return toClient.shift() ?? null;
                    },
                    async stop() {},
                  },
                };
              },
            };
          },
        } as never;
      },
    } as never);

    const transport = await startNodePairedTunnelTransport({
      target: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
      deviceIdentity: identity,
      bootstrapToken,
      bridgeMode: "loopback-tcp",
      onTerminal: vi.fn(),
    });
    transports.push(transport);

    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });
    let readyCount = 0;
    let handshakesAtReady = 0;
    let deviceHttpCompletedDuringHold = false;
    let stopTriggered = false;

    const client = new GatewayClient({
      url: transport.url,
      bootstrapToken,
      preferBootstrapToken: true,
      reconnectAfterBootstrapAuth: true,
      role: "node",
      mode: "node",
      clientName: "node-host",
      clientVersion: "1.0.0",
      deviceIdentity: identity,
      env: testEnv,
      hostDeps: {
        loadDeviceAuthToken: (p) => loadOriginDeviceToken({ ...p, gatewayScope: scope }),
        storeDeviceAuthToken: async (p) => {
          const stored = await storeOriginDeviceToken({ ...p, gatewayScope: scope });
          if (!stored) {
            throw new Error("declined");
          }
          if (p.role === "node" && transport.mode() === "bootstrap") {
            await transport.promoteToDeviceIdentity();
            // Hold bootstrap hello publication while completing a real device-generation HTTP request
            // through the shared bridge. Shared bridge activity must NOT unlock bootstrap hello readiness.
            const httpUrl = transport.url.replace(/^ws:/, "http:") + "/healthz";
            const httpRes = await new Promise<{ status: number; peer: string; body: string }>(
              (resolve, reject) => {
                http
                  .get(httpUrl, (res) => {
                    const chunks: Buffer[] = [];
                    res.on("data", (c) => chunks.push(Buffer.from(c)));
                    res.on("end", () =>
                      resolve({
                        status: res.statusCode ?? 0,
                        peer: String(res.headers["x-iroh-peer-key"] ?? ""),
                        body: Buffer.concat(chunks).toString("utf8"),
                      }),
                    );
                  })
                  .on("error", reject);
              },
            );
            expect(httpRes).toEqual({
              status: 200,
              peer: expectedDeviceKey,
              body: "device-http-ok",
            });
            deviceHttpCompletedDuringHold = true;
            expect(readyCount).toBe(0);
          }
          return stored;
        },
        clearDeviceAuthToken: (p) => clearOriginDeviceToken({ ...p, gatewayScope: scope }),
      },
      onHelloOk: () => {
        if (transport.mode() === "bootstrap") {
          return;
        }
        readyCount += 1;
        handshakesAtReady = seenHandshakes.length;
        // Mirror stopAfterFirstConnect: stopping on first published hello must only happen on the
        // second, device-authenticated WS handshake (never on the retired bootstrap hello).
        stopTriggered = true;
        void client.stopAndWait();
        readyResolve();
      },
    });

    try {
      client.start();
      await Promise.race([
        readyPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("timed out waiting for permanent ready")), 10_000);
        }),
      ]);
      // Expect exact order: (1) bootstrap peer + bootstrapToken, (2) permanent device peer + deviceToken.
      expect(deviceHttpCompletedDuringHold).toBe(true);
      expect(stopTriggered).toBe(true);
      expect(readyCount).toBe(1);
      expect(handshakesAtReady).toBe(2);
      expect(seenHandshakes).toEqual([
        { peerKey: expectedBootstrapKey, bootstrapToken, deviceToken: undefined },
        {
          peerKey: expectedDeviceKey,
          bootstrapToken: undefined,
          deviceToken: "issued-node-token-xyz",
        },
      ]);
      expect(transport.mode()).toBe("device");
    } finally {
      await client.stopAndWait().catch(() => {});
      fs.rmSync(tmpStateDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("concurrent SQLite token insert/clear between startup and connect.challenge never sends a cross-peer credential", async () => {
    const identity = createIdentity();
    const bootstrapToken = "boot-race-654321";
    const expectedBootstrapKey = await deriveBootstrapPeerKey(bootstrapToken, SERVER_KEY);
    const expectedDeviceKey = devicePeerKey(identity.publicKeyPem)!;
    const scope = "paired-tunnel://" + SERVER_KEY.slice(5);
    const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-pt-race-"));
    const testEnv = { ...process.env, OPENCLAW_STATE_DIR: tmpStateDir };

    const seenHandshakes: Array<{
      peerKey: string;
      bootstrapToken?: string;
      deviceToken?: string;
    }> = [];
    let beforeChallenge: (() => Promise<void>) | undefined;

    vi.spyOn(addon, "loadIrohBinding").mockReturnValue({
      bind: async (opts: { secretKey: Buffer }) => {
        const { ed25519SignerFromSeed, formatIrohEndpointKey } =
          await import("../../packages/openclaw-id-protocol/src/index.js");
        const signer = await ed25519SignerFromSeed(opts.secretKey);
        const idHex = Buffer.from(signer.publicKey).toString("hex");
        const peerKey = formatIrohEndpointKey(signer.publicKey);
        return {
          id: () => idHex,
          homeRelayStatus: () => [],
          close: async () => {},
          connect: async (remoteId: string) => {
            let resolveClosed!: (value: { code: number; reason: string }) => void;
            const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
              resolveClosed = resolve;
            });
            return {
              remoteId: () => remoteId,
              pathKind: () => "relay",
              closed: () => closedPromise,
              close: () => resolveClosed({ code: 0, reason: "closed" }),
              openBi: async () => {
                const toClient: Array<Buffer | null> = [];
                let waitClient: (() => void) | undefined;
                const pushToClient = (chunk: Buffer | null) => {
                  toClient.push(chunk);
                  waitClient?.();
                  waitClient = undefined;
                };
                const fromClient: Array<Buffer | null> = [];
                let waitServer: (() => void) | undefined;
                const pushFromClient = (chunk: Buffer | null) => {
                  fromClient.push(chunk);
                  waitServer?.();
                  waitServer = undefined;
                };
                const serverRecv = {
                  async read(): Promise<Buffer | null> {
                    while (fromClient.length === 0) {
                      await new Promise<void>((resolve) => {
                        waitServer = resolve;
                      });
                    }
                    return fromClient.shift() ?? null;
                  },
                  async stop() {},
                };
                void (async () => {
                  const reader = new FrameReader(serverRecv as never);
                  const first = await reader.next();
                  if (!first) {
                    pushToClient(null);
                    return;
                  }
                  parseRequestHead(first);
                  writeRawFrame(pushToClient, encodeHead({ status: 101, protocol: null }));
                  if (beforeChallenge) {
                    const hook = beforeChallenge;
                    beforeChallenge = undefined;
                    await hook();
                  }
                  const challenge = JSON.stringify({
                    type: "event",
                    event: "connect.challenge",
                    payload: { nonce: "nonce-race", ts: Date.now() },
                  });
                  writeRawFrame(
                    pushToClient,
                    encodeWsMessage({ op: "text", data: Buffer.from(challenge, "utf8") }),
                  );
                  for (
                    let frame = await reader.next();
                    frame !== null;
                    frame = await reader.next()
                  ) {
                    const msg = decodeWsMessage(frame);
                    if (msg.op === "close") {
                      writeRawFrame(
                        pushToClient,
                        encodeWsMessage({
                          op: "close",
                          code: msg.code ?? 1000,
                          reason: msg.reason,
                        }),
                      );
                      pushToClient(null);
                      return;
                    }
                    const req = JSON.parse(Buffer.from(msg.data).toString("utf8")) as {
                      type: string;
                      id: string;
                      method: string;
                      params?: {
                        auth?: { bootstrapToken?: string; deviceToken?: string };
                      };
                    };
                    if (req.type === "req" && req.method === "connect") {
                      seenHandshakes.push({
                        peerKey,
                        bootstrapToken: req.params?.auth?.bootstrapToken,
                        deviceToken: req.params?.auth?.deviceToken,
                      });
                      const hello = JSON.stringify({
                        type: "res",
                        id: req.id,
                        ok: true,
                        payload: {
                          type: "hello-ok",
                          protocol: 4,
                          policy: { tickIntervalMs: 30_000 },
                          features: { methods: [], events: [], capabilities: [] },
                          auth: {
                            deviceToken: "issued-after-race-token",
                            role: "node",
                            scopes: [],
                          },
                        },
                      });
                      writeRawFrame(
                        pushToClient,
                        encodeWsMessage({ op: "text", data: Buffer.from(hello, "utf8") }),
                      );
                    }
                  }
                  pushToClient(null);
                })();
                return {
                  send: {
                    async write(buf: Buffer) {
                      pushFromClient(Buffer.from(buf));
                    },
                    async finish() {
                      pushFromClient(null);
                    },
                    async reset() {
                      pushFromClient(null);
                    },
                  },
                  recv: {
                    async read(): Promise<Buffer | null> {
                      while (toClient.length === 0) {
                        await new Promise<void>((resolve) => {
                          waitClient = resolve;
                        });
                      }
                      return toClient.shift() ?? null;
                    },
                    async stop() {},
                  },
                };
              },
            };
          },
        } as never;
      },
    } as never);

    try {
      // Subcase A: startup picked bootstrap peer (no token), then a scoped row is inserted BEFORE connect.challenge.
      // Bootstrap peer must STILL send bootstrapToken (never the raced-in deviceToken).
      const bootTransport = await startNodePairedTunnelTransport({
        target: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
        deviceIdentity: identity,
        bootstrapToken,
        bridgeMode: "loopback-tcp",
        onTerminal: vi.fn(),
      });
      transports.push(bootTransport);

      beforeChallenge = async () => {
        await storeOriginDeviceToken({
          deviceId: identity.deviceId,
          role: "node",
          gatewayScope: scope,
          token: "raced-in-token",
          scopes: [],
          env: testEnv,
        });
      };

      let doneA!: () => void;
      const doneAPromise = new Promise<void>((resolve) => {
        doneA = resolve;
      });
      const clientA = new GatewayClient({
        url: bootTransport.url,
        bootstrapToken,
        preferBootstrapToken: true,
        reconnectAfterBootstrapAuth: true,
        role: "node",
        mode: "node",
        clientName: "node-host",
        clientVersion: "1.0.0",
        deviceIdentity: identity,
        env: testEnv,
        hostDeps: {
          loadDeviceAuthToken: (p) => loadOriginDeviceToken({ ...p, gatewayScope: scope }),
          storeDeviceAuthToken: async (p) => {
            const stored = await storeOriginDeviceToken({ ...p, gatewayScope: scope });
            if (!stored) {
              throw new Error("declined");
            }
            if (p.role === "node" && bootTransport.mode() === "bootstrap") {
              await bootTransport.promoteToDeviceIdentity();
            }
            return stored;
          },
          clearDeviceAuthToken: (p) => clearOriginDeviceToken({ ...p, gatewayScope: scope }),
        },
        onHelloOk: () => {
          if (bootTransport.mode() === "bootstrap") {
            return;
          }
          doneA();
        },
      });
      clientA.start();
      await Promise.race([
        doneAPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("Subcase A timed out")), 10_000);
        }),
      ]);
      await clientA.stopAndWait();
      expect(seenHandshakes).toEqual([
        { peerKey: expectedBootstrapKey, bootstrapToken, deviceToken: undefined },
        {
          peerKey: expectedDeviceKey,
          bootstrapToken: undefined,
          deviceToken: "issued-after-race-token",
        },
      ]);

      // Subcase B: startup picked device peer (scoped token present), then the scoped row is cleared BEFORE connect.challenge.
      // Device peer must NEVER fall back to sending bootstrapToken on the permanent device peer.
      seenHandshakes.length = 0;
      const devTransport = await startNodePairedTunnelTransport({
        target: { relayUrl: RELAY_URL, serverKey: SERVER_KEY },
        deviceIdentity: identity,
        bootstrapToken: undefined,
        bridgeMode: "loopback-tcp",
        onTerminal: vi.fn(),
      });
      transports.push(devTransport);

      beforeChallenge = async () => {
        await clearOriginDeviceToken({
          deviceId: identity.deviceId,
          role: "node",
          gatewayScope: scope,
          env: testEnv,
        });
      };

      let doneB!: () => void;
      const doneBPromise = new Promise<void>((resolve) => {
        doneB = resolve;
      });
      const clientB = new GatewayClient({
        url: devTransport.url,
        bootstrapToken: undefined,
        preferBootstrapToken: false,
        reconnectAfterBootstrapAuth: false,
        role: "node",
        mode: "node",
        clientName: "node-host",
        clientVersion: "1.0.0",
        deviceIdentity: identity,
        env: testEnv,
        hostDeps: {
          loadDeviceAuthToken: (p) => loadOriginDeviceToken({ ...p, gatewayScope: scope }),
          storeDeviceAuthToken: (p) => storeOriginDeviceToken({ ...p, gatewayScope: scope }),
          clearDeviceAuthToken: (p) => clearOriginDeviceToken({ ...p, gatewayScope: scope }),
        },
        onHelloOk: () => {
          doneB();
        },
      });
      clientB.start();
      await Promise.race([
        doneBPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("Subcase B timed out")), 10_000);
        }),
      ]);
      await clientB.stopAndWait();
      expect(seenHandshakes).toEqual([
        { peerKey: expectedDeviceKey, bootstrapToken: undefined, deviceToken: undefined },
      ]);
    } finally {
      fs.rmSync(tmpStateDir, { recursive: true, force: true });
    }
  }, 15_000);
});
