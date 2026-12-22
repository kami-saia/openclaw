import { sleepWithAbort } from "@openclaw/retry";
import type { Connection, Endpoint } from "../../crates/openclaw-iroh-node/index.js";
import {
  ADMISSION_WAIT_MS,
  BROWSER_CHANNEL_ALPN,
  CONNECTION_CLOSE,
  LIVENESS_PROBE_TIMEOUT_MS,
  LIVENESS_REPROBE_MS,
  LIVENESS_SILENCE_MS,
  RELAY_DENIAL_BACKOFF_INITIAL_MS,
  RELAY_DENIAL_BACKOFF_MAX_MS,
  TUNNEL_ALPN,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { NodeDiscoveryError, OpenClawIdNodeRemovedError } from "./openclaw-id-discovery.js";

type NodeDialTarget = {
  serverKey: string;
  relayUrl?: string;
  admit?: (conn: Connection, signal: AbortSignal) => Promise<void>;
};

export class NodeTunnelConnection {
  private current?: Promise<Connection>;
  private connected?: Connection;
  private lastActivity = 0;
  private lastProbe = 0;
  private terminal?: Error;
  private readonly abort = new AbortController();
  private backoff = RELAY_DENIAL_BACKOFF_INITIAL_MS;
  private nextDialAt = 0;
  private probing = false;
  private readonly livenessSilenceMs?: number;
  private readonly livenessReprobeMs: number;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly options: {
      endpoint: Endpoint;
      resolveTarget: (signal: AbortSignal) => Promise<NodeDialTarget>;
      directAddrs?: string[];
      /** When set, liveness probes only fire after this many ms of receive silence on the active connection. */
      livenessSilenceMs?: number;
      /** Minimum interval between probes (defaults to LIVENESS_REPROBE_MS). */
      livenessReprobeMs?: number;
      onTerminal: (error: Error) => void;
    },
  ) {
    this.livenessSilenceMs = options.livenessSilenceMs;
    this.livenessReprobeMs = options.livenessReprobeMs ?? LIVENESS_REPROBE_MS;
    this.timer = setInterval(() => void this.probe(), LIVENESS_SILENCE_MS);
    this.timer.unref();
  }

  /** Records inbound frame activity for the currently active connection; ignores stale connections. */
  noteActivity(conn: Connection): void {
    if (conn === this.connected) {
      this.lastActivity = Date.now();
    }
  }

  pathKind(): string {
    return this.connected?.pathKind() ?? "none";
  }

  private checkStopped(): void {
    this.abort.signal.throwIfAborted();
    if (this.terminal) {
      throw this.terminal;
    }
  }

  private nodeRemoved(): never {
    if (!this.terminal) {
      this.terminal = new OpenClawIdNodeRemovedError();
      this.options.onTerminal(this.terminal);
    }
    throw this.terminal;
  }

  private checkClosed(code?: number): void {
    if (code === CONNECTION_CLOSE.not_a_member || code === CONNECTION_CLOSE.revoked) {
      this.nodeRemoved();
    }
  }

  private async dial(): Promise<Connection> {
    this.checkStopped();
    await sleepWithAbort(Math.max(0, this.nextDialAt - Date.now()), this.abort.signal);
    this.checkStopped();
    const target = await this.options.resolveTarget(this.abort.signal).catch((error: unknown) => {
      if (error instanceof OpenClawIdNodeRemovedError) {
        this.nodeRemoved();
      }
      if (error instanceof NodeDiscoveryError) {
        this.nextDialAt = Date.now() + Math.max(this.backoff, error.retryAfterMs);
        this.backoff = Math.min(this.backoff * 2, RELAY_DENIAL_BACKOFF_MAX_MS);
      }
      throw error;
    });
    this.checkStopped();
    if (this.connected && this.connected.remoteId() !== target.serverKey.slice(5)) {
      this.connected.close(CONNECTION_CLOSE.claw_lost, "server identity changed; reconnect");
    }
    const pending = this.options.endpoint.connect(
      target.serverKey.slice(5),
      Buffer.from(target.admit ? BROWSER_CHANNEL_ALPN : TUNNEL_ALPN),
      {
        relayUrl: target.relayUrl,
        directAddrs: this.options.directAddrs,
      },
    );
    let expired = false;
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, timeout.signal]);
    const deadline = sleepWithAbort(LIVENESS_PROBE_TIMEOUT_MS, signal).then(() => {
      expired = true;
      throw new Error("OpenClaw ID tunnel handshake timed out");
    });
    void pending.then(
      (conn) => {
        if (expired || this.abort.signal.aborted) {
          conn.close(CONNECTION_CLOSE.claw_lost, "dial cancelled");
        }
      },
      () => {},
    );
    let conn: Connection | undefined;
    try {
      conn = await Promise.race([pending, deadline]);
      const close = await Promise.race([
        conn.closed(),
        target.admit ? target.admit(conn, signal) : sleepWithAbort(ADMISSION_WAIT_MS, signal),
        deadline,
      ]);
      if (close) {
        this.checkClosed(close.code);
        throw new Error("OpenClaw ID tunnel closed before admission");
      }
      this.checkStopped();
      this.backoff = RELAY_DENIAL_BACKOFF_INITIAL_MS;
      this.nextDialAt = 0;
      return conn;
    } catch (error) {
      conn?.close(CONNECTION_CLOSE.claw_lost, "admission failed");
      if (this.options.endpoint.homeRelayStatus().some((status) => status.authDeniedReason)) {
        this.nextDialAt = Date.now() + this.backoff;
        this.backoff = Math.min(this.backoff * 2, RELAY_DENIAL_BACKOFF_MAX_MS);
      }
      throw error;
    } finally {
      timeout.abort();
    }
  }

  private installConnection(conn: Connection, pending: Promise<Connection>): void {
    this.current = pending;
    this.connected = conn;
    this.lastActivity = Date.now();
    void conn.closed().then((close) => {
      if (this.current === pending) {
        this.current = undefined;
        this.connected = undefined;
      }
      try {
        this.checkClosed(close.code);
      } catch {}
    });
  }

  async connection(): Promise<Connection> {
    this.checkStopped();
    if (!this.current) {
      const pending = this.dial();
      this.current = pending;
      void pending.then(
        (conn) => {
          if (this.current === pending) {
            this.installConnection(conn, pending);
          } else {
            conn.close(CONNECTION_CLOSE.shutdown, "superseded dial");
          }
        },
        () => {
          if (this.current === pending) {
            this.current = undefined;
          }
        },
      );
    }
    return this.current;
  }

  private async probe(): Promise<void> {
    const now = Date.now();
    if (
      !this.connected ||
      (this.livenessSilenceMs !== undefined && now - this.lastActivity < this.livenessSilenceMs) ||
      now - this.lastProbe < this.livenessReprobeMs ||
      this.probing ||
      this.terminal ||
      this.abort.signal.aborted
    ) {
      return;
    }
    this.probing = true;
    this.lastProbe = now;
    const current = this.connected;
    const activityBeforeProbe = this.lastActivity;
    try {
      const probe = await this.dial();
      if (
        this.livenessSilenceMs !== undefined &&
        this.connected === current &&
        this.lastActivity <= activityBeforeProbe &&
        !this.terminal &&
        !this.abort.signal.aborted
      ) {
        this.installConnection(probe, Promise.resolve(probe));
        current.close(CONNECTION_CLOSE.claw_lost, "liveness probe rotated silent connection");
      } else {
        probe.close(CONNECTION_CLOSE.shutdown, "probe complete");
      }
    } catch {
      if (
        this.terminal ||
        this.livenessSilenceMs === undefined ||
        (this.connected === current && this.lastActivity <= activityBeforeProbe)
      ) {
        current.close(CONNECTION_CLOSE.claw_lost, "claw lost");
      }
    } finally {
      this.probing = false;
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    this.abort.abort();
    await this.options.endpoint.close();
  }
}
