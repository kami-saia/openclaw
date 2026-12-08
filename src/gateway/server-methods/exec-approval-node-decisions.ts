import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ExecApprovalUnavailableDecision } from "../../infra/exec-approvals-core.js";
import { normalizeExecApprovalUnavailableDecisions } from "../../infra/exec-approvals.js";
import {
  NODE_APPROVERS_ENROLL_COMMAND,
  NODE_EXEC_APPROVALS_GET_COMMAND,
  NODE_EXEC_APPROVALS_SET_COMMAND,
} from "../../infra/node-commands.js";
import type { NodeRegistry } from "../node-registry.js";

/**
 * Decisions the approval prompt must not offer.
 *
 * A node host that reports its exec approvals (`get`) but refuses Gateway
 * writes (`set`) owns its own approvals file: it would downgrade a forwarded
 * allow-always to allow-once, so offering it would be a lie. Nodes that do not
 * expose the approvals surface at all (e.g. the macOS app) keep their own
 * allow-always handling, and a disconnected node keeps the requested set
 * because the node-side downgrade still holds. A signed-mode node (it
 * advertises approver enrollment) honours a phone-signed allow-always.
 */
export function execApprovalUnavailableDecisions(
  params: {
    host?: string | null;
    nodeId?: string | null;
    unavailableDecisions?: Parameters<typeof normalizeExecApprovalUnavailableDecisions>[0];
  },
  nodeRegistry: Pick<NodeRegistry, "get"> | undefined,
): readonly ExecApprovalUnavailableDecision[] {
  const requested = normalizeExecApprovalUnavailableDecisions(params.unavailableDecisions);
  const nodeId = normalizeOptionalString(params.nodeId);
  if (normalizeOptionalString(params.host) !== "node" || !nodeId) {
    return requested;
  }
  const commands = nodeRegistry?.get(nodeId)?.declaredCommands;
  const ownsApprovals =
    commands?.includes(NODE_EXEC_APPROVALS_GET_COMMAND) &&
    !commands.includes(NODE_EXEC_APPROVALS_SET_COMMAND) &&
    !commands.includes(NODE_APPROVERS_ENROLL_COMMAND);
  if (!ownsApprovals || requested.includes("allow-always")) {
    return requested;
  }
  return [...requested, "allow-always"];
}
