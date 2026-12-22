/**
 * Phone-signed approval relay: the operator's signature reaches exactly one
 * system.run forward, and only when it names this approval and decision.
 */
import { describe, expect, test, vi } from "vitest";
import { buildSystemRunApprovalBinding } from "../infra/system-run-approval-binding.js";
import type { ExecApprovalManager } from "./exec-approval-manager.js";
import { createTestApprovalManager } from "./exec-approval-manager.test-support.js";
import {
  checkApprovalSignatureRelay,
  type ExecApprovalSignatureRelay,
} from "./exec-approval-signature-relay.js";
import { sanitizeSystemRunParamsForForwarding } from "./node-invoke-system-run-approval.js";
import {
  resolveExecApproval,
  withRequestedExecApproval,
} from "./server-methods/exec-approval.test-support.js";

const argv = ["echo", "SAFE"];
const client = {
  connId: "conn-1",
  connect: {
    scopes: ["operator.write", "operator.approvals"],
    client: { id: "cli-1", mode: "cli" },
    device: { id: "dev-1" },
  },
};

function signed(approvalId: string, decision = "allow-once", ttlMs = 60_000) {
  return {
    approverId: "phone-1",
    payloadJSON: JSON.stringify({
      v: 1,
      nodeId: "node-1",
      approvalId,
      decision,
      binding: { argv },
      expiresAt: Date.now() + ttlMs,
    }),
    signature: "c2ln",
  } satisfies ExecApprovalSignatureRelay;
}

function forward(manager: ExecApprovalManager, runId: string, extra: Record<string, unknown> = {}) {
  return sanitizeSystemRunParamsForForwarding({
    nodeId: "node-1",
    client,
    execApprovalManager: manager,
    rawParams: {
      runId,
      approved: true,
      approvalDecision: "allow-once",
      command: argv,
      rawCommand: "echo SAFE",
      ...extra,
    },
  });
}

async function registerRun(manager: ExecApprovalManager, id: string) {
  const record = manager.create(
    {
      host: "node",
      nodeId: "node-1",
      command: "echo SAFE",
      commandArgv: argv,
      systemRunBinding: buildSystemRunApprovalBinding({
        argv,
        cwd: null,
        agentId: null,
        sessionKey: null,
      }).binding,
      cwd: null,
      agentId: null,
      sessionKey: null,
    },
    60_000,
    id,
  );
  record.requestedByConnId = "conn-1";
  record.requestedByDeviceId = "dev-1";
  record.requestedByClientId = "cli-1";
  record.requestedByDeviceTokenAuth = false;
  // Wrapped: an async function returning the decision would await it.
  return manager.register(record, 60_000);
}

describe("approval signature relay", () => {
  test("hands the signature to the first forward woken by the decision, once", async (testContext) => {
    const manager = createTestApprovalManager(testContext);
    const runId = "approval-signed-1";
    const { decision } = await registerRun(manager, runId);
    const signature = signed(runId);
    // The waiter forwards the instant it is released, as the exec tool does.
    const firstForward = decision.then(() => forward(manager, runId));
    expect(await manager.resolve(runId, "allow-once", "operator", { signature })).toBe(true);
    const first = await firstForward;
    expect(first.ok && (first.params as Record<string, unknown>).approvalSignature).toEqual(
      signature,
    );
    expect(manager.takeSignature(runId)).toBeNull();
  });

  test("strips a caller-supplied approvalSignature", async (testContext) => {
    const manager = createTestApprovalManager(testContext);
    const runId = "approval-unsigned-1";
    const { decision } = await registerRun(manager, runId);
    await manager.resolve(runId, "allow-once", "operator");
    await decision;
    const result = await forward(manager, runId, { approvalSignature: signed(runId) });
    expect(result.ok).toBe(true);
    expect(result.ok && (result.params as Record<string, unknown>).approvalSignature).toBe(
      undefined,
    );
  });

  test.each([
    ["another approval", signed("approval-other"), "allow-once", "different approval"],
    ["another decision", signed("approval-x", "allow-always"), "allow-once", "different decision"],
    ["a deny", signed("approval-x"), "deny", "allow decision"],
    ["an expired payload", signed("approval-x", "allow-once", -1), "allow-once", "expired"],
    ["garbage", { ...signed("approval-x"), payloadJSON: "{" }, "allow-once", "malformed"],
  ] as const)("rejects a signature naming %s", (_label, signature, decision, reason) => {
    expect(checkApprovalSignatureRelay(signature, "approval-x", decision)).toContain(reason);
  });

  test("exec.approval.resolve refuses a mismatched signature and leaves it pending", async (testContext) => {
    await withRequestedExecApproval(
      testContext,
      { request: { id: "approval-signed-1", twoPhase: true } },
      async (approval) => {
        const { id, manager } = approval;
        const resolveWith = async (signature: ExecApprovalSignatureRelay) => {
          const respond = vi.fn();
          await resolveExecApproval({
            ...approval,
            respond,
            context: approval.context,
            decision: "allow-once",
            signature,
          });
          return respond.mock.calls[0];
        };
        const refused = await resolveWith(signed("approval-other"));
        expect(refused?.[0]).toBe(false);
        expect(refused?.[2]).toMatchObject({
          details: { reason: "APPROVAL_SIGNATURE_MISMATCH" },
        });
        expect(manager.getLocalSnapshot(id)?.resolvedAtMs).toBeUndefined();
        const good = signed(id);
        expect((await resolveWith(good))?.[0]).toBe(true);
        expect(manager.takeSignature(id)).toEqual(good);
      },
    );
  });

  test("accepts a signature naming this approval and decision", () => {
    expect(
      checkApprovalSignatureRelay(signed("approval-x"), "approval-x", "allow-once"),
    ).toBeNull();
  });
});
