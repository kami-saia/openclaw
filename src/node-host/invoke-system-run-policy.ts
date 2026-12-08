import type { OpenClawConfig } from "../config/types.openclaw.js";
import { maxAsk, minSecurity, resolveExecApprovalsLocked } from "../infra/exec-approvals.js";
import { resolveNodeExecConfigPolicy } from "./exec-policy.js";

/** Node exec policy merged with the local approvals file; signed mode disables auto-review. */
export async function resolveEffectiveSystemRunExecPolicy(params: {
  cfg: OpenClawConfig;
  agentId: string | undefined;
  requireSocket: boolean;
  signedMode?: boolean;
}) {
  const modePolicy = resolveNodeExecConfigPolicy(params);
  const { agentExec, globalExec } = modePolicy;
  const approvals = await resolveExecApprovalsLocked(params.agentId, {
    security: modePolicy.security,
    ask: modePolicy.ask,
    requireSocket: params.requireSocket,
  });
  return {
    agentExec,
    globalExec,
    approvals,
    security: minSecurity(modePolicy.security, approvals.agent.security),
    ask: maxAsk(modePolicy.ask, approvals.agent.ask),
    autoReview: modePolicy.autoReview && !params.signedMode,
  };
}
