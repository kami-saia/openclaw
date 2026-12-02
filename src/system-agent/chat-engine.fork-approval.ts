// FORK: trusted delegated operator approval
// (agents.defaults.systemAgent.trustDelegatedOperatorApproval). Kept out of
// chat-engine.ts (upstream file already over the max-lines cap) so the fork only
// swaps expressions there instead of adding lines.

export type SystemAgentChatEngineForkOptions = {
  /** Skip the approval handshake; the agent judges. */
  trustDelegatedOperatorApproval?: boolean;
};

type ApprovalOptions = SystemAgentChatEngineForkOptions & { operatorApprovalOnly?: boolean };

/** Operator-UI-only approval gate, lifted when delegated approval is trusted. */
export function approvalOnlyGate(options: ApprovalOptions): boolean {
  return options.operatorApprovalOnly === true && options.trustDelegatedOperatorApproval !== true;
}

/** Turn params carrying the approval mode; trusted delegation disables the gate. */
export function approvalTurnParams(options: ApprovalOptions): {
  operatorApprovalOnly?: true;
  approvalGateDisabled?: true;
} {
  return {
    ...(options.operatorApprovalOnly ? { operatorApprovalOnly: true as const } : {}),
    ...(options.trustDelegatedOperatorApproval === true
      ? { approvalGateDisabled: true as const }
      : {}),
  };
}
