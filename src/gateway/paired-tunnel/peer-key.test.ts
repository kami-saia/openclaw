import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deriveBootstrapPeerKey, devicePeerKey } from "./peer-key.js";

const SERVER_A = `iroh:${"aa".repeat(32)}`;
const SERVER_B = `iroh:${"bb".repeat(32)}`;
const IROH_KEY = /^iroh:[0-9a-f]{64}$/;

describe("paired-tunnel peer keys", () => {
  it("maps a device key to the iroh form of its raw Ed25519 bytes, PEM or base64url", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
    const expected = `iroh:${raw.toString("hex")}`;
    expect(devicePeerKey(raw.toString("base64url"))).toBe(expected);
    expect(devicePeerKey(pem)).toBe(expected);
  });

  it("rejects malformed device keys", () => {
    expect(devicePeerKey("")).toBeUndefined();
    expect(devicePeerKey("not a key!")).toBeUndefined();
    expect(devicePeerKey(Buffer.alloc(31).toString("base64url"))).toBeUndefined();
  });

  it("derives a deterministic bootstrap key bound to both the token and the Gateway key", async () => {
    const first = await deriveBootstrapPeerKey("token-1", SERVER_A);
    expect(first).toMatch(IROH_KEY);
    await expect(deriveBootstrapPeerKey("token-1", SERVER_A)).resolves.toBe(first);
    await expect(deriveBootstrapPeerKey("token-2", SERVER_A)).resolves.not.toBe(first);
    await expect(deriveBootstrapPeerKey("token-1", SERVER_B)).resolves.not.toBe(first);
  });
});
