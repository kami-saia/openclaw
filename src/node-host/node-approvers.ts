/** Node-host side of the approver store; every call runs in the state worker. */
import crypto from "node:crypto";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../state/openclaw-state-worker-store.js";
import type { SignedApprovalAuthorizer } from "./exec-approvals-signed-gate.js";

type Env = { env?: NodeJS.ProcessEnv };

function context(options: Env) {
  return captureOpenClawStateWorkerContext({ env: options.env ?? process.env });
}

export function listNodeApprovers(options: Env = {}) {
  return executeOpenClawStateWorker(context(options), {
    type: "nodeApprovers.list",
    input: {},
  });
}

export function addNodeApprover(params: { publicKey: string; label?: string } & Env) {
  return executeOpenClawStateWorker(context(params), {
    type: "nodeApprovers.add",
    input: { publicKey: params.publicKey, label: params.label, nowMs: Date.now() },
  });
}

export function removeNodeApprover(params: { id: string } & Env) {
  return executeOpenClawStateWorker(context(params), {
    type: "nodeApprovers.remove",
    input: { id: params.id, nowMs: Date.now() },
  });
}

/** Opens a one-shot pairing window; the returned code goes into the QR only. */
export async function beginNodeApproverPairing(params: { nodeId: string } & Env) {
  const code = crypto.randomBytes(16).toString("base64url");
  const { expiresAtMs } = await executeOpenClawStateWorker(context(params), {
    type: "nodeApprovers.pair",
    input: { nodeId: params.nodeId, code, nowMs: Date.now() },
  });
  return { code, expiresAtMs };
}

export function cancelNodeApproverPairing(params: { code: string } & Env) {
  return executeOpenClawStateWorker(context(params), {
    type: "nodeApprovers.pairCancel",
    input: { code: params.code, nowMs: Date.now() },
  });
}

export function getNodeApproverPairingStatus(params: { code: string } & Env) {
  return executeOpenClawStateWorker(context(params), {
    type: "nodeApprovers.pairStatus",
    input: { code: params.code, nowMs: Date.now() },
  });
}

export function enrollNodeApprover(
  params: { nodeId: string; publicKey: string; mac: string; label?: string } & Env,
) {
  return executeOpenClawStateWorker(context(params), {
    type: "nodeApprovers.enroll",
    input: {
      nodeId: params.nodeId,
      publicKey: params.publicKey,
      mac: params.mac,
      label: params.label,
      nowMs: Date.now(),
    },
  });
}

export function createSignedApprovalAuthorizer(options: Env = {}): SignedApprovalAuthorizer {
  return (input) =>
    executeOpenClawStateWorker(context(options), { type: "nodeApprovers.authorize", input });
}
