// Access check for a self-hosted iroh relay serving the paired tunnel. With
// `access.http` pointed here, the relay asks before serving each endpoint and
// serves only this Gateway's tunnel key and the keys the tunnel admits, so the
// relay carries no traffic for strangers.
//
// The relay authenticates the endpoint (challenge signed with its key) before it
// asks, and an admitted key is either a device public key or derived from an
// unguessable live setup code, so the answer leaks nothing a caller can use.
// No rate limit: the check is an in-memory set lookup, and every request comes
// from the relay's own address, so locking that address out would lock out
// every device.
import type { IncomingMessage, ServerResponse } from "node:http";
import { respondNotFound, respondPlainText } from "../control-ui-http-utils.js";
import { readGatewayIngressTransport } from "../ingress-attribution.js";

export const PAIRED_TUNNEL_RELAY_ACCESS_PATH = "/__openclaw__/paired-tunnel/relay-access";

const ENDPOINT_ID_HEADER = "x-iroh-endpoint-id";
const ENDPOINT_ID_PATTERN = /^[0-9a-f]{64}$/;

export type RelayAccessService = {
  status(): { state: string };
  isRelayPeerAdmitted(peerKey: string): boolean;
};

/** Parses the relay's hex endpoint id into the tunnel's `iroh:<hex>` form. */
export function parseRelayEndpointId(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const hex = value.trim().toLowerCase();
  return ENDPOINT_ID_PATTERN.test(hex) ? `iroh:${hex}` : undefined;
}

/**
 * Answers `200 true` when the relay may serve the endpoint and `403 false`
 * otherwise; iroh-relay grants access on `200 true` only. Not found while relay
 * access is off and for requests that arrived through a tunnel themselves.
 */
export function handlePairedTunnelRelayAccessHttpRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  service: RelayAccessService | undefined;
}): true {
  const { req, res, service } = params;
  const transport = readGatewayIngressTransport(req)?.kind;
  if (
    !service ||
    service.status().state !== "on" ||
    (transport !== undefined && transport !== "ordinary")
  ) {
    respondNotFound(res);
    return true;
  }
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    respondPlainText(res, 405, "Method Not Allowed");
    return true;
  }
  const peerKey = parseRelayEndpointId(req.headers[ENDPOINT_ID_HEADER]);
  const allowed = peerKey !== undefined && service.isRelayPeerAdmitted(peerKey);
  respondPlainText(res, allowed ? 200 : 403, allowed ? "true" : "false");
  return true;
}

/**
 * Chains the relay access route ahead of the hooks dispatcher (like the
 * voice-stream route), so the upstream request pipeline carries no fork lines.
 * The path is fixed under `/__openclaw__/` and never overlaps a hooks base path.
 */
export function withPairedTunnelRelayAccessRoute(
  handleHooksRequest: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>,
  getService: () => RelayAccessService | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  return async (req, res) =>
    URL.parse(req.url ?? "/", "http://localhost")?.pathname === PAIRED_TUNNEL_RELAY_ACCESS_PATH
      ? handlePairedTunnelRelayAccessHttpRequest({ req, res, service: getService() })
      : await handleHooksRequest(req, res);
}
