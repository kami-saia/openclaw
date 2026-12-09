import type { OpenClawConfig } from "../config/types.openclaw.js";
import { maxAsk, minSecurity, resolveExecApprovalsLocked } from "../infra/exec-approvals.js";
import { resolveNodeExecConfigPolicy } from "./exec-policy.js";

/**
 * Node exec policy merged with the local approvals file. Signed mode floors the
 * policy at allowlist + on-miss (a full/off node would never ask, so the phone
 * signature would never be checked) and disables auto-review.
 */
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
    security: minSecurity(
      minSecurity(modePolicy.security, approvals.agent.security),
      params.signedMode ? "allowlist" : "full",
    ),
    ask: maxAsk(maxAsk(modePolicy.ask, approvals.agent.ask), params.signedMode ? "on-miss" : "off"),
    autoReview: modePolicy.autoReview && !params.signedMode,
  };
}
