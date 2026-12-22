/** Approver enrollment over node.invoke: signed mode only, node-owned identity, real store. */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { invokeNodeApproverEnroll } from "./invoke-approvers.js";
import {
  beginNodeApproverPairing,
  enrollNodeApprover,
  getNodeApproverPairingStatus,
  listNodeApprovers,
} from "./node-approvers.js";
import { computeApproverEnrollMac } from "./node-approvers.worker.js";
import { buildNodeHostManifest } from "./runtime-manifest.js";

const tempDirs: string[] = [];
const NODE_ID = "node-a";

async function createEnv() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-invoke-approvers-"));
  tempDirs.push(stateDir);
  return { ...process.env, OPENCLAW_STATE_DIR: stateDir };
}

function phoneKey() {
  const { publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return publicKey.export({ format: "der", type: "spki" }).toString("base64");
}

function responder() {
  return {
    json: vi.fn(async () => {}),
    error: vi.fn(async () => {}),
    invalid: vi.fn(async () => {}),
  };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("system.approvers.enroll", () => {
  it("pins the scanned key under this node's own id, not one the caller names", async () => {
    const env = await createEnv();
    const publicKey = phoneKey();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    const mac = computeApproverEnrollMac({ code, publicKey, nodeId: NODE_ID });
    const response = responder();
    await invokeNodeApproverEnroll({
      paramsJSON: JSON.stringify({ publicKey, mac, label: "Pixel" }),
      mode: "signed",
      response,
      loadNodeId: async () => NODE_ID,
      enroll: (input) => enrollNodeApprover({ ...input, env }),
    });
    expect(response.error).not.toHaveBeenCalled();
    expect(response.json).toHaveBeenCalledWith({
      approver: expect.objectContaining({ label: "Pixel" }),
    });
    const [pinned] = await listNodeApprovers({ env });
    expect(pinned?.publicKey).toBe(publicKey);
    expect(await getNodeApproverPairingStatus({ code, env })).toEqual({
      state: "enrolled",
      approverId: pinned?.id,
    });
  });

  it("rejects a MAC computed for another node id", async () => {
    const env = await createEnv();
    const publicKey = phoneKey();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    const response = responder();
    await invokeNodeApproverEnroll({
      paramsJSON: JSON.stringify({
        publicKey,
        mac: computeApproverEnrollMac({ code, publicKey, nodeId: "node-b" }),
      }),
      mode: "signed",
      response,
      loadNodeId: async () => NODE_ID,
      enroll: (input) => enrollNodeApprover({ ...input, env }),
    });
    expect(response.error).toHaveBeenCalledWith(
      "INVALID_REQUEST",
      "approver pairing code does not match",
    );
    expect(await listNodeApprovers({ env })).toEqual([]);
    expect(await getNodeApproverPairingStatus({ code, env })).toMatchObject({ state: "open" });
  });

  it("reports a failed window once the guess cap burns the code", async () => {
    const env = await createEnv();
    const publicKey = phoneKey();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await enrollNodeApprover({ nodeId: NODE_ID, publicKey, mac: "AAAA", env });
    }
    expect(await getNodeApproverPairingStatus({ code, env })).toEqual({ state: "failed" });
    const mac = computeApproverEnrollMac({ code, publicKey, nodeId: NODE_ID });
    expect(await enrollNodeApprover({ nodeId: NODE_ID, publicKey, mac, env })).toMatchObject({
      ok: false,
    });
    expect(await getNodeApproverPairingStatus({ code: "other", env })).toEqual({ state: "gone" });
  });

  it.each(["gateway", "local", undefined] as const)("is unavailable in %s mode", async (mode) => {
    const enroll = vi.fn();
    const response = responder();
    await invokeNodeApproverEnroll({ paramsJSON: "{}", mode, response, enroll });
    expect(response.error).toHaveBeenCalledWith("UNAVAILABLE", expect.any(String));
    expect(enroll).not.toHaveBeenCalled();
  });

  it("rejects unknown fields so a caller cannot smuggle a node id", async () => {
    const enroll = vi.fn();
    const response = responder();
    await invokeNodeApproverEnroll({
      paramsJSON: JSON.stringify({ publicKey: "k", mac: "m", nodeId: "node-b" }),
      mode: "signed",
      response,
      loadNodeId: async () => NODE_ID,
      enroll,
    });
    expect(response.invalid).toHaveBeenCalled();
    expect(enroll).not.toHaveBeenCalled();
  });

  it("is advertised only by signed nodes", () => {
    const manifest = (execApprovalsMode: "gateway" | "local" | "signed") =>
      buildNodeHostManifest({
        pluginManifest: { caps: [], commands: [], pluginTools: [] } as never,
        claudeEnabled: false,
        installedAppsSharingEnabled: false,
        desktopStreamingEnabled: false,
        ephemeral: false,
        systemRunPty: false,
        pathEnv: "",
        execApprovalsMode,
      }).commands;
    expect(manifest("signed")).toContain("system.approvers.enroll");
    expect(manifest("local")).not.toContain("system.approvers.enroll");
    expect(manifest("gateway")).not.toContain("system.approvers.enroll");
  });
});
