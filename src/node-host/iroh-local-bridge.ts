import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Connection } from "../../crates/openclaw-iroh-node/index.js";
import {
  formatUnixGatewayUrl,
  isValidUnixGatewaySocketPath,
} from "../../packages/gateway-client/src/unix-target.js";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import {
  decodeWsMessage,
  encodeHead,
  encodeWsMessage,
  HTTP_STREAM_IDLE_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  MAX_HEAD_FRAME_BYTES,
  MAX_HTTP_DATA_FRAME_BYTES,
  parseResponseHead,
  STREAM_RESET,
  type HeaderPair,
  type TunnelRequestHead,
} from "../../packages/openclaw-id-protocol/src/index.js";
import {
  FrameReader,
  writeDataFrames,
  writeFrame,
} from "../gateway/openclaw-id/tunnel-child/frames.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";

function requestHeaders(raw: string[]): HeaderPair[] {
  const pairs: HeaderPair[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    pairs.push([raw[i]!, raw[i + 1]!]);
  }
  return pairs;
}

function normalizeContextPath(contextPath?: string): string {
  if (!contextPath) {
    return "";
  }
  const trimmed = contextPath.trim();
  if (!trimmed || trimmed === "/") {
    return "";
  }
  return trimmed.startsWith("/")
    ? trimmed.replace(/\/+$/u, "")
    : `/${trimmed.replace(/\/+$/u, "")}`;
}

/**
 * Verifies the leading per-process capability segment on loopback TCP bridges
 * and returns the stripped upstream path+query, or null if unauthorized.
 */
function stripVerifiedBridgeToken(
  rawUrl: string | undefined,
  expectedToken: Buffer,
): string | null {
  const input = rawUrl ?? "/";
  const queryIndex = input.indexOf("?");
  const pathname = queryIndex >= 0 ? input.slice(0, queryIndex) : input;
  const query = queryIndex >= 0 ? input.slice(queryIndex) : "";
  if (!pathname.startsWith("/")) {
    return null;
  }
  const nextSlash = pathname.indexOf("/", 1);
  const segment = nextSlash >= 0 ? pathname.slice(1, nextSlash) : pathname.slice(1);
  const actual = Buffer.from(segment, "utf8");
  if (actual.length !== expectedToken.length || !crypto.timingSafeEqual(actual, expectedToken)) {
    return null;
  }
  const remainder = nextSlash >= 0 ? pathname.slice(nextSlash) : "/";
  return `${remainder || "/"}${query}`;
}

export type IrohLocalBridgeMode = "unix-socket" | "loopback-tcp";

export type IrohLocalBridge = {
  url: string;
  mode: IrohLocalBridgeMode;
  /** Scrubs bridge socket path / loopback URL / capability token from diagnostic strings. */
  scrubDiagnostic(message: string, targetLabel: string): string;
  /** Closes active proxied WS clients so callers reconnect over a promoted tunnel generation. */
  closeActiveWebSockets(code?: number, reason?: string): void;
  close(): Promise<void>;
};

/**
 * Local HTTP + WebSocket bridge over an iroh Connection supplier.
 * Uses a 0600 Unix socket on POSIX and a 256-bit capability-guarded 127.0.0.1 loopback
 * server on win32 (or when loopback-tcp is explicitly requested for tests).
 */
export async function startIrohLocalBridge(options: {
  getConnection: () => Promise<Connection>;
  onActivity?: (conn: Connection) => void;
  mode?: IrohLocalBridgeMode;
  contextPath?: string;
  unavailableBody?: string;
}): Promise<IrohLocalBridge> {
  const mode: IrohLocalBridgeMode =
    options.mode ?? (process.platform === "win32" ? "loopback-tcp" : "unix-socket");
  const contextPath = normalizeContextPath(options.contextPath);
  const unavailableBody = options.unavailableBody ?? "Tunnel unavailable";
  const bridgeToken =
    mode === "loopback-tcp" ? crypto.randomBytes(32).toString("base64url") : undefined;
  const bridgeTokenBuf = bridgeToken ? Buffer.from(bridgeToken, "utf8") : undefined;
  if (bridgeToken) {
    registerSecretValueForRedaction(bridgeToken);
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });

  const open = async (head: TunnelRequestHead) => {
    const conn = await options.getConnection();
    const stream = await conn.openBi();
    const reader = new FrameReader(stream.recv);
    await writeFrame(stream.send, encodeHead(head));
    const next = async (limit?: number) => {
      const frame = await reader.next(limit);
      if (frame !== null) {
        options.onActivity?.(conn);
      }
      return frame;
    };
    return { ...stream, next };
  };

  const resolveUpstreamPath = (rawUrl: string | undefined): string | null => {
    if (!bridgeTokenBuf) {
      return rawUrl ?? "/";
    }
    return stripVerifiedBridgeToken(rawUrl, bridgeTokenBuf);
  };

  const server = http.createServer((req, res) => {
    res.setTimeout(HTTP_STREAM_IDLE_TIMEOUT_MS, () => res.destroy());
    const upstreamPath = resolveUpstreamPath(req.url);
    if (upstreamPath === null) {
      res.writeHead(403, { Connection: "close" });
      res.end();
      return;
    }
    void (async () => {
      const stream = await open({
        kind: "http",
        method: req.method ?? "GET",
        path: upstreamPath,
        headers: requestHeaders(req.rawHeaders),
      });
      const abort = new AbortController();
      const cancel = () => {
        abort.abort();
        void stream.recv.stop(STREAM_RESET.bad_request).catch(() => {});
        void stream.send.reset(STREAM_RESET.bad_request).catch(() => {});
      };
      res.once("close", cancel);
      if (res.destroyed) {
        cancel();
        return;
      }
      let completed = false;
      const sent = (async () => {
        for await (const chunk of req) {
          await writeDataFrames(stream.send, Buffer.from(chunk));
        }
        await stream.send.finish();
      })();
      void sent.catch(() => {
        if (!completed) {
          res.destroy();
        }
      });
      try {
        const frame = await stream.next(MAX_HEAD_FRAME_BYTES);
        if (!frame) {
          throw new Error("missing tunnel response HEAD");
        }
        const head = parseResponseHead(frame);
        if (!("headers" in head)) {
          throw new Error("unexpected WebSocket response");
        }
        res.writeHead(head.status, head.headers.flat());
        for (
          let data = await stream.next(MAX_HTTP_DATA_FRAME_BYTES);
          data !== null;
          data = await stream.next(MAX_HTTP_DATA_FRAME_BYTES)
        ) {
          if (!res.write(data)) {
            await once(res, "drain", { signal: abort.signal });
          }
        }
        completed = true;
        res.end();
      } finally {
        cancel();
        if (!req.complete) {
          res.once("finish", () => req.destroy());
        }
      }
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end(unavailableBody);
      } else {
        res.destroy();
      }
    });
  });

  server.on("upgrade", (req, socket, upgradeHead) => {
    socket.on("error", () => {});
    const upstreamPath = resolveUpstreamPath(req.url);
    if (upstreamPath === null) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
      return;
    }
    void (async () => {
      const stream = await open({
        kind: "ws",
        path: upstreamPath,
        headers: requestHeaders(req.rawHeaders),
        protocols: [],
      });
      const cancel = () => {
        void stream.recv.stop(STREAM_RESET.bad_request).catch(() => {});
        void stream.send.reset(STREAM_RESET.bad_request).catch(() => {});
      };
      socket.once("close", cancel);
      if (socket.destroyed) {
        cancel();
        return;
      }
      const frame = await stream.next(MAX_HEAD_FRAME_BYTES);
      if (!frame) {
        throw new Error("missing tunnel response HEAD");
      }
      const head = parseResponseHead(frame);
      if (socket.destroyed) {
        cancel();
        return;
      }
      if (head.status !== 101) {
        socket.end(
          `HTTP/1.1 ${head.status} Tunnel refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
        cancel();
        return;
      }
      wss.handleUpgrade(req, socket, upgradeHead, (ws) => {
        // After upgrade, ws distinguishes graceful EOF from cancellation. A raw socket close
        // must not reset data still queued behind tunnel backpressure.
        socket.off("close", cancel);
        let tail = Promise.resolve();
        let queued = 0;
        ws.on("error", cancel);
        ws.on("message", (data, binary) => {
          if (++queued >= 16) {
            ws.pause();
          }
          const bytes = Array.isArray(data)
            ? Buffer.concat(data)
            : data instanceof ArrayBuffer
              ? Buffer.from(data)
              : data;
          tail = tail
            .then(() =>
              writeFrame(
                stream.send,
                encodeWsMessage({ op: binary ? "binary" : "text", data: bytes }),
              ),
            )
            .catch(() => ws.terminate())
            .finally(() => {
              if (--queued < 4) {
                ws.resume();
              }
            });
        });
        ws.on("close", (code, reason) => {
          if (code === 1006) {
            cancel();
            return;
          }
          tail = tail
            .then(async () => {
              await writeFrame(
                stream.send,
                encodeWsMessage({ op: "close", code, reason: reason.toString() }),
              );
              await stream.send.finish();
            })
            .catch(cancel);
        });
        void (async () => {
          for (let data = await stream.next(); data !== null; data = await stream.next()) {
            const message = decodeWsMessage(data);
            if (message.op === "close") {
              const code = message.code;
              if (
                code !== null &&
                ((code >= 1000 && code <= 1003) ||
                  (code >= 1007 && code <= 1014) ||
                  (code >= 3000 && code <= 4999))
              ) {
                ws.close(code, message.reason);
              } else {
                ws.close();
              }
              return;
            }
            if (ws.readyState !== WebSocket.OPEN) {
              // Drain the remote half through its close while our ordered FIN settles.
              continue;
            }
            await new Promise<void>((resolve, reject) => {
              ws.send(message.data, { binary: message.op === "binary" }, (error) =>
                error ? reject(error) : resolve(),
              );
            });
          }
          ws.terminate();
        })().catch(() => ws.terminate());
      });
    })().catch(() => socket.destroy());
  });

  let dir: string | undefined;
  let socketPath: string | undefined;
  let url: string;
  if (mode === "unix-socket") {
    const socketName = "gateway.sock";
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-node-"));
    const maxSocketBytes = process.platform === "linux" ? 108 : 103;
    socketPath = path.join(dir, socketName);
    if (
      Buffer.byteLength(socketPath) > maxSocketBytes ||
      !isValidUnixGatewaySocketPath(socketPath)
    ) {
      await fs.rmdir(dir);
      dir = await fs.mkdtemp("/tmp/oc-node-");
      socketPath = path.join(dir, socketName);
    }
    await fs.chmod(dir, 0o700);
    registerSecretValueForRedaction(socketPath);
    try {
      server.listen(socketPath);
      await once(server, "listening");
      await fs.chmod(socketPath, 0o600);
    } catch (error) {
      server.close();
      await fs.rm(dir, { recursive: true, force: true });
      throw error;
    }
    url = formatUnixGatewayUrl(socketPath, contextPath || "/");
  } else {
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    } catch (error) {
      server.close();
      throw error;
    }
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("failed to bind loopback tunnel bridge port");
    }
    url = `ws://127.0.0.1:${addr.port}/${bridgeToken}${contextPath}`;
  }

  return {
    url,
    mode,
    scrubDiagnostic(message: string, targetLabel: string): string {
      let scrubbed = message.replaceAll(url, targetLabel);
      if (socketPath) {
        scrubbed = scrubbed.replaceAll(socketPath, targetLabel);
      }
      if (bridgeToken) {
        scrubbed = scrubbed.replaceAll(bridgeToken, "<redacted>");
      }
      return scrubbed;
    },
    closeActiveWebSockets(code = 1012, reason = "tunnel identity updated") {
      for (const ws of wss.clients) {
        try {
          ws.close(code, reason);
        } catch {
          ws.terminate();
        }
      }
    },
    async close() {
      for (const ws of wss.clients) {
        ws.terminate();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      wss.close();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
