import { afterEach, expect, test, vi } from "vitest";
import type { Connection, Endpoint } from "../../crates/openclaw-iroh-node/index.js";
import { NodeTunnelConnection } from "./openclaw-id-connection.js";

const sessions: NodeTunnelConnection[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.close();
  }
  vi.useRealTimers();
});
function fixture(
  code?: number,
  resolveTarget = async (_signal: AbortSignal) => ({ serverKey: `iroh:${"aa".repeat(32)}` }),
) {
  const closed = new Promise<Awaited<ReturnType<Connection["closed"]>>>((resolve) => {
    if (code !== undefined) {
      resolve({ code, kind: "application", reason: "deliberately unrelated text" });
    }
  });
  const close = vi.fn();
  const conn: Connection = {
    remoteId: () => "aa".repeat(32),
    tlsExporterBinding: vi.fn(),
    openBi: vi.fn(),
    acceptBi: vi.fn(),
    setMaxConcurrentBiStreams: vi.fn(),
    close,
    closed: () => closed,
    pathKind: () => "direct",
    rttMs: () => 1,
  };
  const connect = vi.fn(async () => conn);
  const endpoint: Endpoint = {
    id: () => "bb".repeat(32),
    boundSockets: () => [],
    online: vi.fn(),
    homeRelayStatus: () => [],
    watchHomeRelay: vi.fn(),
    accept: vi.fn(),
    connect,
    close: vi.fn(),
  };
  const terminal = vi.fn();
  const options = {
    endpoint,
    resolveTarget,
    onTerminal: terminal,
  };
  const session = new NodeTunnelConnection(options);
  sessions.push(session);
  return { session, endpoint, conn, terminal, connect, close };
}

test.each([1, 2])(
  "stops on admission/removal code %s, independent of reason text",
  async (code) => {
    const { session, connect, terminal } = fixture(code);
    await expect(session.connection()).rejects.toThrow("re-join this node");
    await expect(session.connection()).rejects.toThrow("re-join this node");
    expect(connect).toHaveBeenCalledTimes(1);
    expect(terminal).toHaveBeenCalledTimes(1);
  },
);

test("waits for admission, shares one dial, then probes a silent connection", async () => {
  vi.useFakeTimers();
  const { session, connect, conn, close } = fixture();
  expect(session.pathKind()).toBe("none");
  const first = session.connection();
  const second = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  expect(await first).toBe(conn);
  expect(await second).toBe(conn);
  expect(session.pathKind()).toBe("direct");
  conn.pathKind = () => "relay";
  expect(session.pathKind()).toBe("relay");
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledWith(0, "probe complete");
});

test("backs off relay-denied dials instead of a tight retry loop", async () => {
  vi.useFakeTimers();
  const { session, endpoint, connect } = fixture();
  endpoint.homeRelayStatus = () => [
    {
      url: "https://relay.invalid",
      connected: false,
      protocolIncompatible: false,
      authDeniedReason: "denied",
    },
  ];
  connect.mockRejectedValue(new Error("relay denied"));
  const first = session.connection();
  const firstRejected = expect(first).rejects.toThrow("relay denied");
  await vi.advanceTimersByTimeAsync(0);
  await firstRejected;
  const next = session.connection();
  const nextRejected = expect(next).rejects.toThrow("relay denied");
  await vi.advanceTimersByTimeAsync(9_999);
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await nextRejected;
  expect(connect).toHaveBeenCalledTimes(2);
});

test("retires the connected server when a freshness probe discovers its replacement", async () => {
  vi.useFakeTimers();
  let serverKey = `iroh:${"aa".repeat(32)}`;
  const { session, connect, close } = fixture(undefined, async () => ({ serverKey }));
  const first = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  await first;
  serverKey = `iroh:${"cc".repeat(32)}`;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(connect).toHaveBeenNthCalledWith(
    2,
    "cc".repeat(32),
    expect.any(Buffer),
    expect.any(Object),
  );
  expect(close).toHaveBeenCalledWith(10, "server identity changed; reconnect");
});

test("does not dial after cancellation during authority refresh", async () => {
  vi.useFakeTimers();
  let finishRefresh!: (value: { serverKey: string }) => void;
  const refreshed = new Promise<{ serverKey: string }>((resolve) => {
    finishRefresh = resolve;
  });
  const { session, connect } = fixture(undefined, () => refreshed);
  const connection = session.connection();
  const rejected = expect(connection).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  await session.close();
  finishRefresh({ serverKey: `iroh:${"aa".repeat(32)}` });
  await rejected;
  expect(connect).not.toHaveBeenCalled();
});

test("activity-gated paired tunnel suppresses probes during 30s ticks and rotates on genuine silence", async () => {
  vi.useFakeTimers();
  let closeFirst!: (close: Awaited<ReturnType<Connection["closed"]>>) => void;
  let closeSecond!: (close: Awaited<ReturnType<Connection["closed"]>>) => void;
  const makeConn = (onClosed: Promise<Awaited<ReturnType<Connection["closed"]>>>) =>
    ({
      remoteId: () => "aa".repeat(32),
      openBi: vi.fn(),
      acceptBi: vi.fn(),
      setMaxConcurrentBiStreams: vi.fn(),
      close: vi.fn(),
      closed: () => onClosed,
      pathKind: () => "relay",
      rttMs: () => 5,
      tlsExporterBinding: vi.fn(),
    }) satisfies Connection;
  const conn1 = makeConn(
    new Promise((r) => {
      closeFirst = r;
    }),
  );
  const conn2 = makeConn(
    new Promise((r) => {
      closeSecond = r;
    }),
  );
  const conn3 = makeConn(new Promise(() => {}));
  const connect = vi
    .fn<Endpoint["connect"]>()
    .mockResolvedValueOnce(conn1)
    .mockResolvedValueOnce(conn2)
    .mockResolvedValueOnce(conn3);
  const endpoint: Endpoint = {
    id: () => "bb".repeat(32),
    boundSockets: () => [],
    online: vi.fn(),
    homeRelayStatus: () => [],
    watchHomeRelay: vi.fn(),
    accept: vi.fn(),
    connect,
    close: vi.fn(),
  };
  const session = new NodeTunnelConnection({
    endpoint,
    resolveTarget: async () => ({ serverKey: `iroh:${"aa".repeat(32)}` }),
    livenessSilenceMs: 45_000,
    livenessReprobeMs: 30_000,
    onTerminal: vi.fn(),
  });
  sessions.push(session);

  const first = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  expect(await first).toBe(conn1);
  expect(connect).toHaveBeenCalledTimes(1);

  // 10 minutes of 30s Gateway ticks -> 0 extra probe dials.
  for (let i = 0; i < 20; i++) {
    await vi.advanceTimersByTimeAsync(30_000);
    session.noteActivity(conn1);
  }
  expect(connect).toHaveBeenCalledTimes(1);

  // Stale/foreign connection activity must NOT suppress probing.
  session.noteActivity(conn2);
  await vi.advanceTimersByTimeAsync(48_000);
  expect(connect).toHaveBeenCalledTimes(2);
  // Healthy probe promotes to active connection and retires the silent blackholed one.
  expect(conn1.close).toHaveBeenCalledWith(10, "liveness probe rotated silent connection");
  expect(conn2.close).not.toHaveBeenCalled();
  expect(await session.connection()).toBe(conn2);
  closeFirst({ code: 10, kind: "application", reason: "rotated" });

  // When the promoted connection later closes, next connection() redials cleanly.
  closeSecond({ code: 0, kind: "transport", reason: "dropped" });
  await Promise.resolve();
  const third = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  expect(await third).toBe(conn3);
  expect(connect).toHaveBeenCalledTimes(3);
});

test("activity-gated probe preserves current connection if activity resumes while probe succeeds or fails", async () => {
  vi.useFakeTimers();
  const makeConn = () =>
    ({
      remoteId: () => "aa".repeat(32),
      openBi: vi.fn(),
      acceptBi: vi.fn(),
      setMaxConcurrentBiStreams: vi.fn(),
      close: vi.fn(),
      closed: () => new Promise<Awaited<ReturnType<Connection["closed"]>>>(() => {}),
      pathKind: () => "relay",
      rttMs: () => 5,
      tlsExporterBinding: vi.fn(),
    }) satisfies Connection;
  const conn1 = makeConn();
  const conn2 = makeConn();
  let resolveProbe2!: (c: Connection) => void;
  let rejectProbe3!: (e: Error) => void;
  const connect = vi
    .fn<Endpoint["connect"]>()
    .mockResolvedValueOnce(conn1)
    .mockImplementationOnce(
      () =>
        new Promise<Connection>((r) => {
          resolveProbe2 = r;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<Connection>((_, rej) => {
          rejectProbe3 = rej;
        }),
    );
  const endpoint: Endpoint = {
    id: () => "bb".repeat(32),
    boundSockets: () => [],
    online: vi.fn(),
    homeRelayStatus: () => [],
    watchHomeRelay: vi.fn(),
    accept: vi.fn(),
    connect,
    close: vi.fn(),
  };
  const session = new NodeTunnelConnection({
    endpoint,
    resolveTarget: async () => ({ serverKey: `iroh:${"aa".repeat(32)}` }),
    livenessSilenceMs: 45_000,
    livenessReprobeMs: 30_000,
    onTerminal: vi.fn(),
  });
  sessions.push(session);

  const first = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  expect(await first).toBe(conn1);

  // Silence triggers probe 2; while probe 2 is in flight, conn1 receives activity.
  await vi.advanceTimersByTimeAsync(48_000);
  expect(connect).toHaveBeenCalledTimes(2);
  session.noteActivity(conn1);
  resolveProbe2(conn2);
  await vi.advanceTimersByTimeAsync(600);
  expect(conn1.close).not.toHaveBeenCalled();
  expect(conn2.close).toHaveBeenCalledWith(0, "probe complete");
  expect(await session.connection()).toBe(conn1);

  // Silence triggers probe 3; while probe 3 is in flight, conn1 receives activity, then probe 3 fails.
  await vi.advanceTimersByTimeAsync(48_000);
  expect(connect).toHaveBeenCalledTimes(3);
  session.noteActivity(conn1);
  rejectProbe3(new Error("transient relay blip"));
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(100);
  expect(conn1.close).not.toHaveBeenCalled();
  expect(await session.connection()).toBe(conn1);
});
