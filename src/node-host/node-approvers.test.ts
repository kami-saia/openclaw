/** Approver store: enrollment window, failure cap, and replay through the real state worker. */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSystemRunApprovalBinding } from "../infra/system-run-approval-binding.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import {
  addNodeApprover,
  beginNodeApproverPairing,
  createSignedApprovalAuthorizer,
  enrollNodeApprover,
  listNodeApprovers,
  removeNodeApprover,
} from "./node-approvers.js";
import {
  computeApproverEnrollMac,
  NODE_APPROVER_PAIRING_MAX_FAILURES,
} from "./node-approvers.worker.js";

const tempDirs: string[] = [];
const NODE_ID = "node-a";

async function createEnv() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-node-approvers-"));
  tempDirs.push(stateDir);
  return { ...process.env, OPENCLAW_STATE_DIR: stateDir };
}

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("node approvers", () => {
  it("enrolls with the scanned code and closes the window after one use", async () => {
    const env = await createEnv();
    const phone = keypair();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    const mac = computeApproverEnrollMac({ code, publicKey: phone.publicKey, nodeId: NODE_ID });
    const first = await enrollNodeApprover({
      nodeId: NODE_ID,
      publicKey: phone.publicKey,
      mac,
      label: "Pixel",
      env,
    });
    expect(first).toMatchObject({ ok: true, approver: { label: "Pixel" } });
    const second = keypair();
    const replayed = await enrollNodeApprover({
      nodeId: NODE_ID,
      publicKey: second.publicKey,
      mac: computeApproverEnrollMac({ code, publicKey: second.publicKey, nodeId: NODE_ID }),
      env,
    });
    expect(replayed).toEqual({ ok: false, reason: "no approver pairing is open" });
    expect((await listNodeApprovers({ env })).map((entry) => entry.publicKey)).toEqual([
      phone.publicKey,
    ]);
  });

  it("rejects a MAC bound to another node id or key", async () => {
    const env = await createEnv();
    const phone = keypair();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    const wrongNode = await enrollNodeApprover({
      nodeId: NODE_ID,
      publicKey: phone.publicKey,
      mac: computeApproverEnrollMac({ code, publicKey: phone.publicKey, nodeId: "node-b" }),
      env,
    });
    expect(wrongNode).toEqual({ ok: false, reason: "approver pairing code does not match" });
    const swapped = keypair();
    const wrongKey = await enrollNodeApprover({
      nodeId: NODE_ID,
      publicKey: swapped.publicKey,
      mac: computeApproverEnrollMac({ code, publicKey: phone.publicKey, nodeId: NODE_ID }),
      env,
    });
    expect(wrongKey.ok).toBe(false);
    expect(await listNodeApprovers({ env })).toEqual([]);
  });

  it("deletes the challenge after the failure cap", async () => {
    const env = await createEnv();
    const phone = keypair();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    for (let i = 0; i < NODE_APPROVER_PAIRING_MAX_FAILURES; i += 1) {
      await enrollNodeApprover({ nodeId: NODE_ID, publicKey: phone.publicKey, mac: "AAAA", env });
    }
    const late = await enrollNodeApprover({
      nodeId: NODE_ID,
      publicKey: phone.publicKey,
      mac: computeApproverEnrollMac({ code, publicKey: phone.publicKey, nodeId: NODE_ID }),
      env,
    });
    expect(late).toEqual({ ok: false, reason: "no approver pairing is open" });
  });

  it("admits exactly one of two concurrent enrollments", async () => {
    const env = await createEnv();
    const { code } = await beginNodeApproverPairing({ nodeId: NODE_ID, env });
    const phones = [keypair(), keypair()];
    const results = await Promise.all(
      phones.map((phone) =>
        enrollNodeApprover({
          nodeId: NODE_ID,
          publicKey: phone.publicKey,
          mac: computeApproverEnrollMac({ code, publicKey: phone.publicKey, nodeId: NODE_ID }),
          env,
        }),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await listNodeApprovers({ env })).toHaveLength(1);
  });

  it.each(["ap-1", "__proto__", "constructor", "toString", "hasOwnProperty"])(
    "burns approval id %s once and survives a store reopen",
    async (approvalId) => {
      const env = await createEnv();
      const phone = keypair();
      const approver = await addNodeApprover({ publicKey: phone.publicKey, env });
      const request = { argv: ["echo", "ok"], agentId: "main", sessionKey: "s1" };
      const payloadJSON = JSON.stringify({
        v: 1,
        nodeId: NODE_ID,
        approvalId,
        decision: "allow-once",
        binding: buildSystemRunApprovalBinding(request).binding,
        expiresAt: Date.now() + 60_000,
      });
      const signature = {
        approverId: approver.id,
        payloadJSON,
        signature: crypto
          .sign("sha256", Buffer.from(payloadJSON), { key: phone.privateKey, dsaEncoding: "der" })
          .toString("base64"),
      };
      const authorize = createSignedApprovalAuthorizer({ env });
      const input = { signature, nodeId: NODE_ID, request, nowMs: Date.now() };
      await expect(authorize(input)).resolves.toMatchObject({ ok: true });
      await expect(authorize(input)).resolves.toEqual({
        ok: false,
        reason: "signed approval already used",
      });
      await closeOpenClawStateDatabaseAsync();
      closeOpenClawStateDatabaseForTest();
      await expect(authorize(input)).resolves.toEqual({
        ok: false,
        reason: "signed approval already used",
      });
      await removeNodeApprover({ id: approver.id, env });
      await expect(authorize({ ...input, signature: { ...signature } })).resolves.toEqual({
        ok: false,
        reason: "approver is not enrolled on this node",
      });
    },
  );
});
