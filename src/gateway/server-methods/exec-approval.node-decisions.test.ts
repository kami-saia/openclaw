import { describe, expect, it, vi } from "vitest";
import {
  createExecApprovalFixture,
  requestExecApproval,
  resolveExecApproval,
} from "./exec-approval.test-support.js";

const OWNS_APPROVALS = ["system.run", "system.execApprovals.get"];

async function requestAndResolve(
  testContext: Parameters<typeof createExecApprovalFixture>[0],
  declaredCommands: string[] | undefined,
  decision: "allow-once" | "allow-always",
) {
  const { handlers } = await createExecApprovalFixture(testContext);
  const respond = vi.fn();
  const resolveRespond = vi.fn();
  let requested: { request?: { allowedDecisions?: string[] } } | undefined;
  let resolving: Promise<unknown> | undefined;
  const nodeRegistry = {
    get: (id: string) => (declaredCommands && id === "node-1" ? { declaredCommands } : undefined),
  };
  const context = {
    nodeRegistry,
    broadcast: (event: string, payload: unknown) => {
      if (event !== "exec.approval.requested") {
        return;
      }
      requested = payload as typeof requested;
      const id = (payload as { id?: string })?.id ?? "";
      resolving = resolveExecApproval({
        handlers,
        id,
        decision,
        respond: resolveRespond,
        context: { broadcast: () => {} },
      });
      if (decision === "allow-always") {
        // A refused resolve leaves the request pending; settle it.
        void resolving.then(() =>
          resolveExecApproval({
            handlers,
            id,
            decision: "allow-once",
            respond: vi.fn(),
            context: { broadcast: () => {} },
          }),
        );
      }
    },
  };
  await requestExecApproval({ handlers, respond, context });
  await resolving;
  return { allowed: requested?.request?.allowedDecisions, resolveRespond };
}

describe("exec.approval.request node allow-always", () => {
  it("hides allow-always for node hosts that own their approvals", async (testContext) => {
    const { allowed } = await requestAndResolve(testContext, OWNS_APPROVALS, "allow-once");
    expect(allowed).toEqual(["allow-once", "deny"]);
  });

  it("refuses an allow-always resolve for those nodes", async (testContext) => {
    const { resolveRespond } = await requestAndResolve(testContext, OWNS_APPROVALS, "allow-always");
    expect(resolveRespond.mock.calls[0]?.[0]).toBe(false);
  });

  it.for([
    ["gateway-managed node", [...OWNS_APPROVALS, "system.execApprovals.set"]],
    ["node without an approvals surface", ["system.run"]],
    ["signed-mode node", [...OWNS_APPROVALS, "system.approvers.enroll"]],
    ["disconnected node", undefined],
  ] as const)("keeps allow-always for a %s", async ([, commands], testContext) => {
    const { allowed, resolveRespond } = await requestAndResolve(
      testContext,
      commands ? [...commands] : undefined,
      "allow-always",
    );
    expect(allowed).toContain("allow-always");
    expect(resolveRespond).toHaveBeenCalledWith(true, { ok: true }, undefined);
  });
});
