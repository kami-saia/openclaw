/**
 * Signed approvals mode: the Gateway relays approvals but cannot assert them.
 * Anything approval-shaped is dropped unless an enrolled approver signed it for
 * this node, this exact request, and it has not been used before.
 */
import type { NodeHostExecApprovalsMode } from "../config/zod-schema.node-host.js";
import { loadApproverNodeId } from "./approver-node-id.js";
import { parseExecApprovalSignature } from "./exec-approval-signature.js";
import type { SignedApprovalVerification } from "./exec-approval-signature.js";
import type { SystemRunParams } from "./invoke-types.js";

export type SignedApprovalGateResult =
  | { ok: true; params: SystemRunParams; verifiedDecision: "allow-once" | "allow-always" | null }
  | { ok: false; message: string };

export type SignedApprovalAuthorizer = (input: {
  signature: NonNullable<ReturnType<typeof parseExecApprovalSignature>>;
  nodeId: string;
  request: {
    argv: string[];
    cwd?: string | null;
    agentId?: string | null;
    sessionKey?: string | null;
    env?: Record<string, string>;
    mutableFileOperand?: unknown;
  };
  nowMs: number;
}) => Promise<SignedApprovalVerification>;

function stripApproval(params: SystemRunParams): SystemRunParams {
  const {
    approved: _approved,
    approvalDecision: _decision,
    approvalSource: _source,
    approvalSignature: _signature,
    ...rest
  } = params;
  return rest;
}

export async function applySignedExecApprovalGate(params: {
  params: SystemRunParams;
  mode: NodeHostExecApprovalsMode | undefined;
  /** Defaults to this node's own saved identity, never the invoke frame. */
  nodeId?: string;
  authorize?: SignedApprovalAuthorizer;
  nowMs?: number;
}): Promise<SignedApprovalGateResult> {
  const request = params.params;
  if (params.mode !== "signed") {
    return { ok: true, params: request, verifiedDecision: null };
  }
  if (request.env && Object.keys(request.env).length > 0) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: env overrides are refused in signed approvals mode",
    };
  }
  if (request.executionContext !== undefined && request.executionContext !== null) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: executionContext overrides are refused in signed approvals mode",
    };
  }
  const stripped = stripApproval(request);
  if (request.approvalSignature === undefined || request.approvalSignature === null) {
    return { ok: true, params: stripped, verifiedDecision: null };
  }
  const signature = parseExecApprovalSignature(request.approvalSignature);
  if (!signature) {
    return { ok: false, message: "SYSTEM_RUN_DENIED: malformed approval signature" };
  }
  const nodeId = params.nodeId ?? (await loadApproverNodeId());
  if (!nodeId) {
    return {
      ok: false,
      message: "SYSTEM_RUN_DENIED: node identity unavailable for signed approval",
    };
  }
  const authorize =
    params.authorize ?? (await import("./node-approvers.js")).createSignedApprovalAuthorizer();
  const verdict = await authorize({
    signature,
    nodeId,
    request: {
      argv: request.command,
      cwd: request.cwd,
      agentId: request.agentId,
      sessionKey: request.sessionKey,
      mutableFileOperand: request.systemRunPlan?.mutableFileOperand ?? undefined,
    },
    nowMs: params.nowMs ?? Date.now(),
  });
  if (!verdict.ok) {
    return { ok: false, message: "SYSTEM_RUN_DENIED: " + verdict.reason };
  }
  return {
    ok: true,
    params: { ...stripped, approvalDecision: verdict.payload.decision },
    verifiedDecision: verdict.payload.decision,
  };
}
