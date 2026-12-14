import { parseCanonicalIpAddress } from "@openclaw/net-policy/ip";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { requireTlsFingerprint } from "../../../packages/gateway-client/src/client-address-utils.js";
import { parseTcpPort } from "../../infra/tcp-port.js";
import type { NodeHostConfig, NodeHostGatewayConfig } from "../../node-host/config.js";
import {
  nodeHostCloudflareAccessConfigFromEnv,
  nodeHostGatewaysShareOrigin,
} from "../../node-host/gateway-cloudflare-access.js";
import {
  normalizePairedTunnelRelayUrl,
  normalizePairedTunnelServerKey,
} from "../../node-host/paired-tunnel-target.js";
import { decodePairingSetupCode } from "../../pairing/setup-code.js";

type NodePairGatewayOptions = ReturnType<typeof resolveNodePairGatewayPayload>;

function gatewayHostForComparison(host: string): string {
  return host.includes(":") ? (parseCanonicalIpAddress(host)?.toString() ?? host) : host;
}

function gatewayConfigFromUrl(
  url: string,
  tlsFingerprint?: string,
): NodeHostGatewayConfig & Required<Pick<NodeHostGatewayConfig, "host" | "port" | "tls">> {
  const parsed = new URL(url);
  const tls = parsed.protocol === "wss:";
  return {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : tls ? 443 : 80,
    ...(parsed.pathname !== "/" ? { contextPath: parsed.pathname } : {}),
    tls,
    ...(tlsFingerprint ? { tlsFingerprint } : {}),
  };
}

export function resolveNodePairGatewayOptions(
  input: string,
  options: { allowExpired?: boolean } = {},
): NodePairGatewayOptions {
  return resolveNodePairGatewayPayload(decodePairingSetupCode(input, options));
}

/** Project a validated pairing payload into the canonical node-host candidate list. */
export function resolveNodePairGatewayPayload(payload: ReturnType<typeof decodePairingSetupCode>) {
  const candidates = (payload.urls ?? [payload.url]).map((url) =>
    gatewayConfigFromUrl(url, url === payload.url ? payload.tlsFingerprint : undefined),
  );
  const primary = candidates[0]!;
  return {
    host: primary.host,
    port: primary.port,
    ...(primary.contextPath ? { contextPath: primary.contextPath } : {}),
    tls: primary.tls,
    ...(primary.tlsFingerprint ? { tlsFingerprint: primary.tlsFingerprint } : {}),
    bootstrapToken: payload.bootstrapToken,
    ...(payload.expiresAtMs !== undefined ? { expiresAtMs: payload.expiresAtMs } : {}),
    ...(payload.relay ? { relay: payload.relay } : {}),
    candidates,
  };
}

const LOOPBACK_PLACEHOLDER_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackOnlyPairCandidates(pair: NodePairGatewayOptions): boolean {
  return (
    pair.candidates.length > 0 &&
    pair.candidates.every((c) => LOOPBACK_PLACEHOLDER_HOSTS.has((c.host ?? "").toLowerCase()))
  );
}

export function resolveNodeGatewayOptions(
  options: Pick<NodeHostGatewayConfig, "host" | "contextPath" | "tls" | "tlsFingerprint"> & {
    port?: string | number;
    relay?: boolean;
    relayUrl?: string;
    relayServerKey?: string;
  },
  config: NodeHostConfig | null,
  pair?: NodePairGatewayOptions,
  env: NodeJS.ProcessEnv = process.env,
) {
  const savedPort = config?.gateway?.port ?? 18789;
  const savedGateway =
    pair &&
    config?.gateway &&
    !nodeHostGatewaysShareOrigin({ ...config.gateway, port: savedPort }, pair.candidates[0]!)
      ? undefined
      : config?.gateway;
  const baselineHost = pair?.host ?? savedGateway?.host ?? "127.0.0.1";
  const baselinePort = pair?.port ?? savedPort;
  const host = normalizeOptionalString(options.host) || baselineHost;
  const port = options.port === undefined ? baselinePort : parseTcpPort(options.port);
  const endpointChanged =
    gatewayHostForComparison(host) !== gatewayHostForComparison(baselineHost) ||
    (port !== null && port !== baselinePort);
  const baselineTlsFingerprint = pair?.tlsFingerprint ?? savedGateway?.tlsFingerprint;
  // Empty CLI values must not discard the saved endpoint's certificate pin.
  const selectedTlsFingerprint =
    options.tls === false
      ? undefined
      : (normalizeOptionalString(options.tlsFingerprint) ??
        (endpointChanged ? undefined : baselineTlsFingerprint));
  const baselineTls = pair?.tls ?? savedGateway?.tls;
  const tlsFingerprint = selectedTlsFingerprint
    ? requireTlsFingerprint(selectedTlsFingerprint)
    : undefined;
  const tls =
    typeof options.tls === "boolean"
      ? options.tls
      : Boolean(tlsFingerprint) || (endpointChanged ? undefined : baselineTls);
  const contextPath =
    normalizeOptionalString(options.contextPath) ??
    (options.contextPath !== undefined || endpointChanged
      ? undefined
      : (pair?.contextPath ?? savedGateway?.contextPath));
  const hasExplicitDirectEndpoint =
    options.host !== undefined ||
    options.port !== undefined ||
    options.tls !== undefined ||
    options.tlsFingerprint !== undefined;
  const hasExplicitRelayFlags =
    options.relayUrl !== undefined || options.relayServerKey !== undefined;
  if (hasExplicitRelayFlags && (!options.relayUrl || !options.relayServerKey)) {
    throw new Error("--relay-url and --relay-server-key must be provided together");
  }
  if ((hasExplicitRelayFlags || options.relay === true) && hasExplicitDirectEndpoint) {
    throw new Error("relay options cannot be combined with direct --host/--port/--tls flags");
  }
  if (options.relay === true && !hasExplicitRelayFlags && !pair?.relay) {
    throw new Error(
      "--relay requires a pairing setup code with relay metadata or --relay-url/--relay-server-key",
    );
  }

  const autoSelectPairRelay =
    Boolean(pair?.relay) && !hasExplicitDirectEndpoint && isLoopbackOnlyPairCandidates(pair!);
  const explicitPairedTunnel = hasExplicitRelayFlags
    ? {
        relayUrl: normalizePairedTunnelRelayUrl(options.relayUrl, "--relay-url"),
        serverKey: normalizePairedTunnelServerKey(options.relayServerKey, "--relay-server-key"),
      }
    : undefined;
  if (explicitPairedTunnel && pair?.relay && explicitPairedTunnel.serverKey !== pair.relay.pk) {
    throw new Error("--relay-server-key conflicts with the pairing setup code's pinned relay key");
  }
  const pairPairedTunnel =
    !explicitPairedTunnel && (options.relay === true || autoSelectPairRelay) && pair?.relay
      ? {
          relayUrl: normalizePairedTunnelRelayUrl(pair.relay.url, "pair.relay.url"),
          serverKey: normalizePairedTunnelServerKey(pair.relay.pk, "pair.relay.pk"),
        }
      : undefined;
  const selectedPairedTunnel = explicitPairedTunnel ?? pairPairedTunnel;

  const hasExplicitEndpoint = hasExplicitDirectEndpoint || options.contextPath !== undefined;
  const gatewayTarget: NodeHostGatewayConfig | undefined = selectedPairedTunnel
    ? {
        kind: "paired-tunnel",
        pairedTunnel: selectedPairedTunnel,
        ...(contextPath ? { contextPath } : {}),
      }
    : !pair &&
        !hasExplicitEndpoint &&
        (savedGateway?.kind === "openclaw-id" || savedGateway?.kind === "paired-tunnel")
      ? savedGateway
      : undefined;
  const cloudflareAccess = gatewayTarget
    ? undefined
    : ((endpointChanged ? undefined : savedGateway?.cloudflareAccess) ??
      nodeHostCloudflareAccessConfigFromEnv(env));
  const gatewayCandidates = gatewayTarget
    ? undefined
    : pair && !hasExplicitEndpoint
      ? pair.candidates.map((candidate, index) =>
          index === 0 && cloudflareAccess ? { ...candidate, cloudflareAccess } : candidate,
        )
      : undefined;

  return {
    host,
    port,
    contextPath,
    tls,
    tlsFingerprint,
    cloudflareAccess,
    gatewayCandidates,
    gatewayTarget,
  };
}
