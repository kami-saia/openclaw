// Dedicated loopback listener for a self-hosted iroh relay's access check. It
// serves the relay-access route and nothing else, so a relay on another host
// can reach it over a port forward without getting a path to the rest of the
// Gateway.
import http, { type Server } from "node:http";
import {
  handlePairedTunnelRelayAccessHttpRequest,
  PAIRED_TUNNEL_RELAY_ACCESS_PATH,
  type RelayAccessService,
} from "./relay-access-http.js";

export type RelayAccessListener = { port: number; close: () => Promise<void> };

/** Starts the listener on `127.0.0.1:<port>`; port 0 picks a free one (tests). */
export async function startRelayAccessListener(params: {
  port: number;
  service: RelayAccessService;
  onError?: (error: Error) => void;
}): Promise<RelayAccessListener> {
  const server: Server = http.createServer((req, res) => {
    // The check carries no body; drain anything sent so the socket can close.
    req.resume();
    // One check per connection: a client that sends a body gets no keep-alive.
    res.setHeader("Connection", "close");
    if (
      URL.parse(req.url ?? "/", "http://localhost")?.pathname !== PAIRED_TUNNEL_RELAY_ACCESS_PATH
    ) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Not Found");
      return;
    }
    handlePairedTunnelRelayAccessHttpRequest({ req, res, service: params.service });
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 5_000;
  server.maxHeadersCount = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(params.port, "127.0.0.1", () => {
      server.off("error", reject);
      // A later socket-level error must never surface as an uncaught exception.
      server.on("error", (error) => params.onError?.(error));
      resolve();
    });
  });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : params.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
