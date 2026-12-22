// Relay access bridge client: dials a bridge that runs next to a self-hosted iroh-relay
// and answers its access checks over that one connection, so the relay host needs no
// port forward into this machine. The dial goes through the relay (outbound HTTPS only).
// A Gateway behind a bridge binds relay-only (see relayAccessBindOptions), so neither the
// bridge nor paired devices learn its local addresses. The bridge opens one bidirectional stream per check:
// it writes the 32-byte endpoint id and finishes, the child writes one byte (1 = admit,
// 0 = refuse) and finishes. Answers come from the same admitted set the tunnel uses.
import type { IrohConnection, IrohEndpoint, IrohRecvStream, IrohSendStream } from "./addon.js";
import { logFingerprint } from "./keyfile.js";

/** ALPN of the relay access bridge protocol. */
export const RELAY_ACCESS_ALPN = "openclaw/relay-access/1";
const RELAY_ACCESS_ALPN_BYTES = new TextEncoder().encode(RELAY_ACCESS_ALPN);

const ENDPOINT_ID_BYTES = 32;
/** Checks the bridge may run at once on this connection. */
const MAX_CONCURRENT_CHECKS = 32;
/** A check that does not deliver its id in time is reset. */
const CHECK_READ_TIMEOUT_MS = 2_000;
/** An answer the bridge does not take in time (no stream credit) is reset. */
const CHECK_WRITE_TIMEOUT_MS = 2_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** A connection that lived this long resets the retry backoff. */
const STABLE_MS = 60_000;
const STREAM_RESET_BAD_REQUEST = 1;

/**
 * Endpoint bind options for a tunnel that uses a relay access bridge. Such a Gateway sits
 * where the relay host cannot reach in, so it binds no IP transports: the relay host never
 * learns its local or NAT addresses, and every device path goes through the relay.
 */
export function relayAccessBindOptions(relayAccessBridge: string | undefined): {
  ipTransports?: false;
} {
  return relayAccessBridge ? { ipTransports: false } : {};
}

export class RelayAccessBridgeClient {
  private stopped = false;
  private retryDelayMs = RETRY_MIN_MS;
  private conn: IrohConnection | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly params: {
      endpoint: IrohEndpoint;
      /** Bridge endpoint id, bare lowercase hex. */
      bridgeId: string;
      relayUrl: string;
      /** Whether the relay may serve `peerKey` (`iroh:<hex>`). */
      isAdmitted: (peerKey: string) => boolean;
      log: (message: string) => void;
      retryMinMs?: number;
    },
  ) {}

  /** Dials and serves the bridge until stopped, reconnecting with backoff. */
  async run(): Promise<void> {
    const fp = logFingerprint(this.params.bridgeId);
    const minMs = this.params.retryMinMs ?? RETRY_MIN_MS;
    this.retryDelayMs = minMs;
    while (!this.stopped) {
      const startedAt = Date.now();
      try {
        const conn = await this.params.endpoint.connect(
          this.params.bridgeId,
          RELAY_ACCESS_ALPN_BYTES,
          { relayUrl: this.params.relayUrl },
        );
        if (this.stopped) {
          conn.close(0, "shutdown");
          return;
        }
        if (conn.remoteId() !== this.params.bridgeId) {
          conn.close(1, "unexpected peer");
          throw new Error("bridge answered with another endpoint id");
        }
        this.conn = conn;
        this.params.log(`relay access bridge connected: bridge=${fp}`);
        await this.serve(conn);
        const info = await conn.closed();
        this.params.log(`relay access bridge closed: bridge=${fp} ${info.kind} ${info.reason}`);
      } catch (error) {
        if (this.stopped) {
          return;
        }
        this.params.log(`relay access bridge dial failed: bridge=${fp}: ${short(error)}`);
      } finally {
        this.conn = undefined;
      }
      if (this.stopped) {
        return;
      }
      const wait = Date.now() - startedAt >= STABLE_MS ? minMs : this.retryDelayMs;
      this.retryDelayMs = Math.min(wait * 2, RETRY_MAX_MS);
      await this.sleep(wait);
    }
  }

  /** Closes the bridge connection and ends the dial loop. */
  stop(): void {
    this.stopped = true;
    this.conn?.close(0, "shutdown");
    this.wake?.();
  }

  // Answers checks until the connection ends. Streams beyond the credit queue at the bridge.
  private async serve(conn: IrohConnection): Promise<void> {
    conn.setMaxConcurrentBiStreams(MAX_CONCURRENT_CHECKS);
    for (;;) {
      let bi: { send: IrohSendStream; recv: IrohRecvStream };
      try {
        bi = await conn.acceptBi();
      } catch {
        return;
      }
      void this.answer(bi).catch(() => {});
    }
  }

  private async answer(bi: { send: IrohSendStream; recv: IrohRecvStream }): Promise<void> {
    const id = await readEndpointId(bi.recv);
    if (!id) {
      await bi.send.reset(STREAM_RESET_BAD_REQUEST).catch(() => {});
      return;
    }
    await writeAnswer(bi.send, this.params.isAdmitted(`iroh:${id}`));
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref();
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    }).finally(() => {
      this.wake = undefined;
    });
  }
}

/**
 * Reads exactly 32 bytes followed by end of stream, within the read timeout. Returns
 * the id as lowercase hex, or null for a short, long or slow stream.
 */
export async function readEndpointId(recv: IrohRecvStream): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CHECK_READ_TIMEOUT_MS);
    timer.unref();
  });
  const read = (async () => {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = await recv.read(ENDPOINT_ID_BYTES + 1);
      if (!chunk || chunk.length === 0) {
        break;
      }
      total += chunk.length;
      if (total > ENDPOINT_ID_BYTES) {
        return null;
      }
      chunks.push(chunk);
    }
    return total === ENDPOINT_ID_BYTES ? Buffer.concat(chunks).toString("hex") : null;
  })();
  try {
    const id = await Promise.race([read, timeout]);
    if (id === null) {
      await recv.stop(STREAM_RESET_BAD_REQUEST).catch(() => {});
    }
    return id;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Writes the one-byte answer and finishes, or resets the stream if that stalls. */
export async function writeAnswer(send: IrohSendStream, admitted: boolean): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), CHECK_WRITE_TIMEOUT_MS);
    timer.unref();
  });
  const write = (async () => {
    await send.write(Uint8Array.of(admitted ? 1 : 0));
    await send.finish();
    return true;
  })();
  try {
    if (!(await Promise.race([write, timeout]))) {
      await send.reset(STREAM_RESET_BAD_REQUEST).catch(() => {});
    }
  } catch {
    await send.reset(STREAM_RESET_BAD_REQUEST).catch(() => {});
  } finally {
    clearTimeout(timer);
  }
}

function short(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
}
