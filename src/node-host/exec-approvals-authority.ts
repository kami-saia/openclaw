import {
  nodeOwnsExecApprovals,
  type NodeHostExecApprovalsMode,
} from "../config/zod-schema.node-host.js";

export { nodeOwnsExecApprovals };

/**
 * A Gateway-forwarded allow-always would write a durable grant into this node's
 * approvals file. Local-only nodes accept it for this run only; signed nodes
 * keep it only after applySignedExecApprovalGate verified the approver signed it.
 */
export function applyNodeExecApprovalsAuthority<T extends { approvalDecision?: string | null }>(
  params: T,
  mode: NodeHostExecApprovalsMode | undefined,
): T {
  return mode === "local" && params.approvalDecision === "allow-always"
    ? { ...params, approvalDecision: "allow-once" }
    : params;
}
