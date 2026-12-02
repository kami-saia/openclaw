import { afterEach, describe, expect, it } from "vitest";
import { PAIRED_TUNNEL_RELAY_ACCESS_PATH } from "./relay-access-http.js";
import { startRelayAccessListener, type RelayAccessListener } from "./relay-access-listener.js";

const HEX = "ab".repeat(32);
let listener: RelayAccessListener | undefined;

afterEach(async () => {
  await listener?.close();
  listener = undefined;
});

async function start(admitted: string[]) {
  listener = await startRelayAccessListener({
    port: 0,
    service: {
      status: () => ({ state: "on" }),
      isRelayPeerAdmitted: (key) => admitted.includes(key),
    },
  });
  return `http://127.0.0.1:${listener.port}`;
}

describe("startRelayAccessListener", () => {
  it("answers the access check for admitted and unknown keys", async () => {
    const base = await start([`iroh:${HEX}`]);
    const ok = await fetch(base + PAIRED_TUNNEL_RELAY_ACCESS_PATH, {
      method: "POST",
      headers: { "x-iroh-endpoint-id": HEX },
    });
    expect([ok.status, await ok.text()]).toEqual([200, "true"]);
    const denied = await fetch(base + PAIRED_TUNNEL_RELAY_ACCESS_PATH, {
      method: "POST",
      headers: { "x-iroh-endpoint-id": "cd".repeat(32) },
    });
    expect([denied.status, await denied.text()]).toEqual([403, "false"]);
  });

  it("keeps independent Gateways authoritative when sharing a relay", async () => {
    const personal = new Set([`iroh:${HEX}`]);
    const workKey = "cd".repeat(32);
    const base = await start([...personal]);
    const work = await startRelayAccessListener({
      port: 0,
      service: {
        status: () => ({ state: "on" }),
        isRelayPeerAdmitted: (key) => key === `iroh:${workKey}`,
      },
    });
    try {
      for (const [url, key, status] of [
        [base, HEX, 200],
        [base, workKey, 403],
        [`http://127.0.0.1:${work.port}`, workKey, 200],
        [`http://127.0.0.1:${work.port}`, HEX, 403],
      ] as const) {
        const res = await fetch(url + PAIRED_TUNNEL_RELAY_ACCESS_PATH, {
          method: "POST",
          headers: { "x-iroh-endpoint-id": key },
        });
        expect([res.status, await res.text()]).toEqual([status, status === 200 ? "true" : "false"]);
      }
    } finally {
      await work.close();
    }
  });

  it("serves no other path", async () => {
    const base = await start([`iroh:${HEX}`]);
    for (const path of [
      "/",
      "/health",
      "/__openclaw__/paired-tunnel/relay-access/x",
      "/hooks/wake",
    ]) {
      const res = await fetch(base + path, {
        method: "POST",
        headers: { "x-iroh-endpoint-id": HEX },
      });
      expect(res.status).toBe(404);
    }
  });

  it("binds loopback only", async () => {
    const base = await start([]);
    expect(base.startsWith("http://127.0.0.1:")).toBe(true);
  });
});
