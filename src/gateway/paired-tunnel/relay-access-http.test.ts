import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { markGatewayIngressTransport } from "../ingress-attribution.js";
import {
  handlePairedTunnelRelayAccessHttpRequest,
  parseRelayEndpointId,
  withPairedTunnelRelayAccessRoute,
} from "./relay-access-http.js";

const HEX = "ab".repeat(32);

function request(method: string, endpointId?: string): IncomingMessage {
  return {
    method,
    headers: endpointId === undefined ? {} : { "x-iroh-endpoint-id": endpointId },
  } as IncomingMessage;
}

function response() {
  const out = { status: 0, body: "", headers: {} as Record<string, string> };
  const res = {
    set statusCode(value: number) {
      out.status = value;
    },
    setHeader(name: string, value: string) {
      out.headers[name.toLowerCase()] = value;
    },
    end(body: string) {
      out.body = body;
    },
  } as unknown as ServerResponse;
  return { res, out };
}

function service(admitted: string[], state = "on") {
  return {
    status: () => ({ state }),
    isRelayPeerAdmitted: (key: string) => admitted.includes(key),
  };
}

describe("withPairedTunnelRelayAccessRoute", () => {
  it("claims only the exact relay-access path and passes the rest to hooks", async () => {
    const hooks = vi.fn(async () => false);
    const route = withPairedTunnelRelayAccessRoute(hooks, () => service([`iroh:${HEX}`]));

    const claimed = response();
    const req = { ...request("POST", HEX), url: "/__openclaw__/paired-tunnel/relay-access?x=1" };
    await expect(route(req as IncomingMessage, claimed.res)).resolves.toBe(true);
    expect(claimed.out).toMatchObject({ status: 200, body: "true" });
    expect(hooks).not.toHaveBeenCalled();

    for (const url of ["/hooks/wake", "/__openclaw__/paired-tunnel/relay-access/x"]) {
      const other = response();
      await expect(
        route({ ...request("POST", HEX), url } as IncomingMessage, other.res),
      ).resolves.toBe(false);
    }
    expect(hooks).toHaveBeenCalledTimes(2);
  });
});

describe("parseRelayEndpointId", () => {
  it("accepts 64 hex chars only and normalizes case", () => {
    expect(parseRelayEndpointId(HEX.toUpperCase())).toBe(`iroh:${HEX}`);
    expect(parseRelayEndpointId(`iroh:${HEX}`)).toBeUndefined();
    expect(parseRelayEndpointId(HEX.slice(2))).toBeUndefined();
    expect(parseRelayEndpointId([HEX, HEX])).toBeUndefined();
    expect(parseRelayEndpointId(undefined)).toBeUndefined();
  });
});

describe("handlePairedTunnelRelayAccessHttpRequest", () => {
  it("grants with 200 true only for an admitted key", () => {
    const ok = response();
    handlePairedTunnelRelayAccessHttpRequest({
      req: request("POST", HEX),
      res: ok.res,
      service: service([`iroh:${HEX}`]),
    });
    expect(ok.out).toMatchObject({ status: 200, body: "true" });
    expect(ok.out.headers["cache-control"]).toBe("no-store");

    const denied = response();
    handlePairedTunnelRelayAccessHttpRequest({
      req: request("POST", "cd".repeat(32)),
      res: denied.res,
      service: service([`iroh:${HEX}`]),
    });
    expect(denied.out).toMatchObject({ status: 403, body: "false" });

    const missing = response();
    handlePairedTunnelRelayAccessHttpRequest({
      req: request("POST"),
      res: missing.res,
      service: service([`iroh:${HEX}`]),
    });
    expect(missing.out).toMatchObject({ status: 403, body: "false" });
  });

  it("rejects other methods", () => {
    const r = response();
    handlePairedTunnelRelayAccessHttpRequest({
      req: request("GET", HEX),
      res: r.res,
      service: service([`iroh:${HEX}`]),
    });
    expect(r.out.status).toBe(405);
    expect(r.out.headers.allow).toBe("POST");
  });

  it("is not found while relay access is off", () => {
    for (const svc of [undefined, service([`iroh:${HEX}`], "off")]) {
      const r = response();
      handlePairedTunnelRelayAccessHttpRequest({
        req: request("POST", HEX),
        res: r.res,
        service: svc,
      });
      expect(r.out.status).toBe(404);
    }
  });

  it("is not found for requests that came through a tunnel", () => {
    const req = request("POST", HEX);
    markGatewayIngressTransport(req, {
      kind: "paired-tunnel",
      peerKey: `iroh:${HEX}`,
      clientIp: "fd00::1",
    });
    const r = response();
    handlePairedTunnelRelayAccessHttpRequest({
      req,
      res: r.res,
      service: service([`iroh:${HEX}`]),
    });
    expect(r.out.status).toBe(404);
  });
});
