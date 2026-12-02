import { describe, expect, it } from "vitest";
import { OpenClawSchema } from "./zod-schema.js";

const parse = (gateway: unknown) => OpenClawSchema.safeParse({ gateway });

describe("gateway.pairedTunnel", () => {
  it("round-trips the switch and relay", () => {
    const pairedTunnel = { enabled: true, relayUrl: "https://relay.example.test/" };
    const parsed = parse({ pairedTunnel });
    expect(parsed.success && parsed.data.gateway?.pairedTunnel).toStrictEqual(pairedTunnel);
  });

  it("allows plain HTTP only for loopback relays and rejects unknown keys", () => {
    expect(parse({ pairedTunnel: { relayUrl: "http://127.0.0.1:3340/" } }).success).toBe(true);
    expect(parse({ pairedTunnel: { relayUrl: "http://relay.example.test/" } }).success).toBe(false);
    expect(parse({ pairedTunnel: { enabled: true, peers: [] } }).success).toBe(false);
  });

  it("takes a relay access check port that differs from the Gateway's ports", () => {
    expect(parse({ pairedTunnel: { relayAccessPort: 18798 } }).success).toBe(true);
    expect(parse({ pairedTunnel: { relayAccessPort: 0 } }).success).toBe(false);
    expect(parse({ pairedTunnel: { relayAccessPort: 65_536 } }).success).toBe(false);
    const clash = parse({ pairedTunnel: { relayAccessPort: 18789 } });
    expect(clash.error?.issues[0]?.path).toEqual(["gateway", "pairedTunnel", "relayAccessPort"]);
    expect(parse({ port: 19000, pairedTunnel: { relayAccessPort: 19000 } }).success).toBe(false);
  });

  it("takes a relay access bridge endpoint id with or without the iroh: prefix", () => {
    const hex = "0123456789abcdef".repeat(4);
    expect(parse({ pairedTunnel: { relayAccessBridge: hex } }).success).toBe(true);
    expect(parse({ pairedTunnel: { relayAccessBridge: `iroh:${hex}` } }).success).toBe(true);
    expect(parse({ pairedTunnel: { relayAccessBridge: hex.toUpperCase() } }).success).toBe(false);
    expect(parse({ pairedTunnel: { relayAccessBridge: hex.slice(1) } }).success).toBe(false);
    expect(parse({ pairedTunnel: { relayAccessBridge: `ssh:${hex}` } }).success).toBe(false);
  });

  it("cannot be enabled together with OpenClaw ID", () => {
    const parsed = parse({ pairedTunnel: { enabled: true }, openclawId: { enabled: true } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(["gateway", "pairedTunnel", "enabled"]);
    expect(parse({ pairedTunnel: { enabled: true }, openclawId: { enabled: false } }).success).toBe(
      true,
    );
  });
});
