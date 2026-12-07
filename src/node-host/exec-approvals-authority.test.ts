/** Tests node-local exec approvals authority on Gateway-forwarded decisions. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/client.js";
import { applyNodeExecApprovalsAuthority } from "./exec-approvals-authority.js";
import { handleSystemRunInvoke } from "./invoke-system-run.js";
import { handleInvoke } from "./invoke.js";

vi.mock("./invoke-system-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./invoke-system-run.js")>()),
  handleSystemRunInvoke: vi.fn(async () => {}),
}));

afterEach(() => {
  vi.mocked(handleSystemRunInvoke).mockClear();
});

describe("node exec approvals authority", () => {
  it.each([
    [undefined, "allow-always", "allow-always"],
    ["gateway", "allow-always", "allow-always"],
    ["local", "allow-always", "allow-once"],
    ["local", "allow-once", "allow-once"],
    ["local", undefined, undefined],
  ] as const)("mode %s turns %s into %s", (mode, decision, expected) => {
    const params = { command: ["echo"], ...(decision ? { approvalDecision: decision } : {}) };
    expect(applyNodeExecApprovalsAuthority(params, mode).approvalDecision).toBe(expected);
  });

  it.each([
    ["gateway", "allow-always"],
    ["local", "allow-once"],
  ] as const)("system.run on a %s node forwards %s to the run handler", async (mode, expected) => {
    const request = vi.fn<GatewayClient["request"]>().mockResolvedValue(null);
    await handleInvoke(
      {
        id: "run",
        nodeId: "node-1",
        command: "system.run",
        paramsJSON: JSON.stringify({
          command: ["echo", "ok"],
          approved: true,
          approvalDecision: "allow-always",
        }),
      },
      { request } as unknown as GatewayClient,
      { current: async () => [] },
      undefined,
      { execApprovalsMode: mode },
    );
    expect(handleSystemRunInvoke).toHaveBeenCalledTimes(1);
    expect(vi.mocked(handleSystemRunInvoke).mock.calls[0]?.[0].params.approvalDecision).toBe(
      expected,
    );
  });
});
