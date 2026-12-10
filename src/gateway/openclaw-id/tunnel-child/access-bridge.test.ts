/* oxlint-disable typescript/unbound-method -- assertions reference vi.fn() stream mocks, never invoked unbound. */
import { describe, expect, it, vi } from "vitest";
import {
  RELAY_ACCESS_ALPN,
  RelayAccessBridgeClient,
  readEndpointId,
  relayAccessBindOptions,
  writeAnswer,
} from "./access-bridge.js";
import type { IrohConnection, IrohEndpoint, IrohRecvStream, IrohSendStream } from "./addon.js";

const BRIDGE = "b".repeat(64);
const ADMITTED = "a".repeat(64);
const OTHER = "c".repeat(64);

function recvOf(chunks: Array<Buffer | null>, opts?: { hang?: boolean }): IrohRecvStream {
  const queue = [...chunks];
  return {
    read: vi.fn(async () => {
      if (queue.length === 0) {
        if (opts?.hang) {
          return new Promise<Buffer | null>(() => {});
        }
        return null;
      }
      return queue.shift() ?? null;
    }),
    stop: vi.fn(async () => {}),
  };
}

function sendSpy() {
  const written: number[] = [];
  const send: IrohSendStream & { written: number[] } = {
    written,
    write: vi.fn(async (data: Uint8Array) => {
      written.push(...data);
    }),
    finish: vi.fn(async () => {}),
    reset: vi.fn(async () => {}),
  };
  return send;
}

/** A connection that hands out the given streams, then ends. */
function fakeConn(
  streams: Array<{ send: IrohSendStream; recv: IrohRecvStream }>,
  remoteId = BRIDGE,
) {
  let end: (() => void) | undefined;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  const conn = {
    remoteId: () => remoteId,
    setMaxConcurrentBiStreams: vi.fn(),
    acceptBi: vi.fn(async () => {
      const next = streams.shift();
      if (next) {
        return next;
      }
      await ended;
      throw new Error("closed");
    }),
    openBi: vi.fn(),
    close: vi.fn(() => end?.()),
    closed: vi.fn(async () => {
      await ended;
      return { reason: "closed", kind: "locally_closed" };
    }),
    pathKind: () => "relay",
    rttMs: () => null,
  };
  return { conn: conn as unknown as IrohConnection & typeof conn, end: () => end?.() };
}

describe("readEndpointId", () => {
  it("returns the hex id for exactly 32 bytes then end of stream", async () => {
    const id = Buffer.from(ADMITTED, "hex");
    expect(await readEndpointId(recvOf([id.subarray(0, 10), id.subarray(10)]))).toBe(ADMITTED);
  });

  it("refuses short and long streams", async () => {
    const short = recvOf([Buffer.alloc(31)]);
    expect(await readEndpointId(short)).toBeNull();
    expect(short.stop).toHaveBeenCalled();
    expect(await readEndpointId(recvOf([Buffer.alloc(33)]))).toBeNull();
    expect(await readEndpointId(recvOf([Buffer.alloc(32), Buffer.alloc(1)]))).toBeNull();
  });

  it("gives up on a stream that never finishes", async () => {
    vi.useFakeTimers();
    try {
      const recv = recvOf([Buffer.alloc(32)], { hang: true });
      const pending = readEndpointId(recv);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(await pending).toBeNull();
      expect(recv.stop).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RelayAccessBridgeClient", () => {
  it("dials the bridge through the relay only and answers each check from the admitted set", async () => {
    const yes = sendSpy();
    const no = sendSpy();
    const bad = sendSpy();
    const { conn } = fakeConn([
      { send: yes, recv: recvOf([Buffer.from(ADMITTED, "hex")]) },
      { send: no, recv: recvOf([Buffer.from(OTHER, "hex")]) },
      { send: bad, recv: recvOf([Buffer.alloc(5)]) },
    ]);
    const connect = vi.fn(async () => conn);
    const client = new RelayAccessBridgeClient({
      endpoint: { connect } as unknown as IrohEndpoint,
      bridgeId: BRIDGE,
      relayUrl: "https://relay.example.test/",
      isAdmitted: (key) => key === `iroh:${ADMITTED}`,
      log: () => {},
    });
    const running = client.run();
    await vi.waitFor(() => expect(no.finish).toHaveBeenCalled());
    await vi.waitFor(() => expect(bad.reset).toHaveBeenCalled());
    expect(connect).toHaveBeenCalledWith(BRIDGE, new TextEncoder().encode(RELAY_ACCESS_ALPN), {
      relayUrl: "https://relay.example.test/",
    });
    expect(conn.setMaxConcurrentBiStreams).toHaveBeenCalledWith(32);
    expect(yes.written).toEqual([1]);
    expect(yes.finish).toHaveBeenCalled();
    expect(no.written).toEqual([0]);
    expect(bad.write).not.toHaveBeenCalled();
    client.stop();
    await running;
    expect(conn.close).toHaveBeenCalledWith(0, "shutdown");
  });

  it("refuses a connection from an endpoint other than the bridge", async () => {
    const { conn } = fakeConn([], OTHER);
    const logs: string[] = [];
    let calls = 0;
    const client = new RelayAccessBridgeClient({
      endpoint: {
        connect: vi.fn(async () => {
          calls += 1;
          return conn;
        }),
      } as unknown as IrohEndpoint,
      bridgeId: BRIDGE,
      relayUrl: "https://relay.example.test/",
      isAdmitted: () => true,
      log: (line) => logs.push(line),
      retryMinMs: 5,
    });
    const running = client.run();
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    client.stop();
    await running;
    expect(conn.close).toHaveBeenCalledWith(1, "unexpected peer");
    expect(conn.acceptBi).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("another endpoint id"))).toBe(true);
  });

  it("redials after the connection ends and stops promptly while waiting", async () => {
    const first = fakeConn([]);
    const second = fakeConn([]);
    const conns = [first.conn, second.conn];
    const connect = vi.fn(async () => {
      const next = conns.shift();
      if (!next) {
        throw new Error("relay down");
      }
      return next;
    });
    const client = new RelayAccessBridgeClient({
      endpoint: { connect } as unknown as IrohEndpoint,
      bridgeId: BRIDGE,
      relayUrl: "https://relay.example.test/",
      isAdmitted: () => false,
      log: () => {},
      retryMinMs: 5,
    });
    const running = client.run();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    first.end();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    second.end();
    await vi.waitFor(() => expect(connect.mock.calls.length).toBeGreaterThanOrEqual(3));
    client.stop();
    await running;
  });
});

describe("writeAnswer", () => {
  it("writes one byte and finishes", async () => {
    const send = sendSpy();
    await writeAnswer(send, true);
    expect(send.written).toEqual([1]);
    expect(send.finish).toHaveBeenCalled();
    expect(send.reset).not.toHaveBeenCalled();
  });

  it("resets a stream whose write never completes", async () => {
    vi.useFakeTimers();
    try {
      const send = sendSpy();
      send.write = vi.fn(() => new Promise<void>(() => {}));
      const done = writeAnswer(send, false);
      await vi.advanceTimersByTimeAsync(2_000);
      await done;
      expect(send.reset).toHaveBeenCalledWith(1);
      expect(send.finish).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("relayAccessBindOptions", () => {
  it("binds relay-only behind a bridge and keeps direct paths otherwise", () => {
    expect(relayAccessBindOptions(BRIDGE)).toEqual({ ipTransports: false });
    expect(relayAccessBindOptions(undefined)).toEqual({});
    expect(relayAccessBindOptions("")).toEqual({});
  });
});
