/** system.approvers.enroll: the phone pins its signing key with the code it scanned here. */
import { z } from "zod";
import type { NodeHostExecApprovalsMode } from "../config/zod-schema.node-host.js";
import type { NodeInvokeResponder } from "./client.js";
import { loadNodeHostConfig } from "./config.js";
import { decodeNodeInvokeParams } from "./invoke-payload.js";
import type { enrollNodeApprover } from "./node-approvers.js";

const EnrollParamsSchema = z
  .object({
    publicKey: z.string().min(1).max(512),
    mac: z.string().min(1).max(128),
    label: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export async function invokeNodeApproverEnroll(params: {
  paramsJSON?: string | null;
  mode: NodeHostExecApprovalsMode | undefined;
  response: Pick<NodeInvokeResponder, "json" | "error" | "invalid">;
  /** Defaults to this node's saved identity; the invoke frame is never trusted for it. */
  loadNodeId?: () => Promise<string | undefined>;
  enroll?: typeof enrollNodeApprover;
}): Promise<void> {
  const { response } = params;
  if (params.mode !== "signed") {
    await response.error("UNAVAILABLE", "approver enrollment requires signed exec approvals mode");
    return;
  }
  let input: z.infer<typeof EnrollParamsSchema>;
  try {
    input = EnrollParamsSchema.parse(decodeNodeInvokeParams<unknown>(params.paramsJSON));
  } catch (err) {
    await response.invalid(err);
    return;
  }
  const loadNodeId = params.loadNodeId ?? (async () => (await loadNodeHostConfig())?.nodeId);
  const nodeId = await loadNodeId();
  if (!nodeId) {
    await response.error("UNAVAILABLE", "node identity unavailable for approver enrollment");
    return;
  }
  const enroll = params.enroll ?? (await import("./node-approvers.js")).enrollNodeApprover;
  const result = await enroll({ nodeId, ...input });
  if (!result.ok) {
    await response.error("INVALID_REQUEST", result.reason);
    return;
  }
  const { id, label, addedAtMs } = result.approver;
  await response.json({ approver: { id, ...(label ? { label } : {}), addedAtMs } });
}
