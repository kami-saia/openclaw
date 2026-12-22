/** Node-local approver keys, pairing challenge, and replay cache (signed approvals mode). */
import crypto from "node:crypto";
import { updateConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import { readConfigMachineStateRowInDatabase } from "../state/config-machine-state.js";
import type { WorkerWriteOperationContext } from "../state/worker-operation-registry.js";
import {
  approverIdForPublicKey,
  normalizeApproverPublicKey,
  verifySignedExecApproval,
  type ExecApprovalSignature,
  type ExecApprover,
  type SignedApprovalRequest,
  type SignedApprovalVerification,
} from "./exec-approval-signature.js";

export const NODE_APPROVERS_STATE_KEY = "nodeHost.approvers";
export const NODE_APPROVERS_PAIRING_STATE_KEY = "nodeHost.approvers.pairing";
export const NODE_APPROVER_PAIRING_TTL_MS = 5 * 60_000;
export const NODE_APPROVER_PAIRING_MAX_FAILURES = 5;
const ENROLL_MAC_DOMAIN = "openclaw-node-approver-enroll-v1\0";
const MAX_APPROVERS = 16;

type ApproversState = {
  version: 1;
  approvers: ExecApprover[];
  /** approvalId -> expiresAt; pruned on every write. */
  used: Record<string, number>;
};

type PairingState = {
  version: 1;
  nodeId: string;
  code: string;
  expiresAtMs: number;
  failures: number;
  /** Set once the window closes, so the pairing CLI can tell the outcome; the CLI deletes the row. */
  closed?: { outcome: "enrolled"; approverId: string } | { outcome: "failed" };
};

export type NodeApproverPairingStatus =
  | { state: "open"; expiresAtMs: number }
  | { state: "enrolled"; approverId: string }
  | { state: "failed" | "expired" | "gone" };

export type NodeApproverEnrollResult =
  | { ok: true; approver: ExecApprover }
  | { ok: false; reason: string };

function toNullProtoUsed(raw: unknown): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  if (!raw || typeof raw !== "object") {
    return out;
  }
  // SAFETY: non-null object checked above; each value is checked below.
  for (const [id, expiresAt] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
      Object.defineProperty(out, id, {
        value: expiresAt,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function normalizeState(stored: ApproversState | undefined): ApproversState {
  return {
    version: 1,
    approvers: Array.isArray(stored?.approvers) ? stored.approvers : [],
    used: toNullProtoUsed(stored?.used),
  };
}

function pruneUsed(used: Record<string, number>, nowMs: number): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  for (const [id, expiresAt] of Object.entries(used)) {
    if (typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > nowMs) {
      Object.defineProperty(out, id, {
        value: expiresAt,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** HMAC the phone computes over its public key and the node id it scanned. */
export function computeApproverEnrollMac(params: {
  code: string;
  publicKey: string;
  nodeId: string;
}): string {
  return crypto
    .createHmac("sha256", Buffer.from(params.code, "base64url"))
    .update(ENROLL_MAC_DOMAIN)
    .update(params.nodeId, "utf8")
    .update("\0")
    .update(Buffer.from(params.publicKey, "base64"))
    .digest("base64");
}

function macMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "base64");
  const b = Buffer.from(actual, "base64");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function addApprover(
  state: ApproversState,
  publicKey: string,
  label: string | undefined,
  nowMs: number,
): { state: ApproversState; approver: ExecApprover } {
  const normalized = normalizeApproverPublicKey(publicKey);
  const id = approverIdForPublicKey(normalized);
  const existing = state.approvers.find((entry) => entry.id === id);
  if (existing) {
    return { state, approver: existing };
  }
  if (state.approvers.length >= MAX_APPROVERS) {
    throw new Error("too many approvers enrolled; remove one first");
  }
  const approver: ExecApprover = {
    id,
    publicKey: normalized,
    ...(label?.trim() ? { label: label.trim().slice(0, 64) } : {}),
    addedAtMs: nowMs,
  };
  return { state: { ...state, approvers: [...state.approvers, approver] }, approver };
}

function listApprovers(_input: Record<string, never>, context: WorkerWriteOperationContext) {
  return context.write(
    ({ db }) => {
      const row = readConfigMachineStateRowInDatabase(db, NODE_APPROVERS_STATE_KEY);
      // SAFETY: this worker is the only writer; normalizeState repairs older rows.
      return normalizeState(row ? (JSON.parse(row.value_json) as ApproversState) : undefined)
        .approvers;
    },
    { operationLabel: "node-approvers.list" },
  );
}

function addApproverOp(
  input: { publicKey: string; label?: string; nowMs: number },
  context: WorkerWriteOperationContext,
): ExecApprover {
  return context.write(
    ({ db }) => {
      let approver: ExecApprover | undefined;
      updateConfigMachineStateInDatabase<ApproversState>(
        db,
        NODE_APPROVERS_STATE_KEY,
        (stored) => {
          const result = addApprover(
            normalizeState(stored),
            input.publicKey,
            input.label,
            input.nowMs,
          );
          approver = result.approver;
          return { ...result.state, used: pruneUsed(result.state.used, input.nowMs) };
        },
        input.nowMs,
      );
      // SAFETY: the update callback assigns approver before it returns.
      return approver as ExecApprover;
    },
    { operationLabel: "node-approvers.add" },
  );
}

function removeApprover(
  input: { id: string; nowMs: number },
  context: WorkerWriteOperationContext,
): boolean {
  return context.write(
    ({ db }) => {
      let removed = false;
      updateConfigMachineStateInDatabase<ApproversState>(
        db,
        NODE_APPROVERS_STATE_KEY,
        (stored) => {
          const state = normalizeState(stored);
          const approvers = state.approvers.filter((entry) => entry.id !== input.id);
          removed = approvers.length !== state.approvers.length;
          return { ...state, approvers, used: pruneUsed(state.used, input.nowMs) };
        },
        input.nowMs,
      );
      return removed;
    },
    { operationLabel: "node-approvers.remove" },
  );
}

function beginPairing(
  input: { nodeId: string; code: string; nowMs: number },
  context: WorkerWriteOperationContext,
): { expiresAtMs: number } {
  const expiresAtMs = input.nowMs + NODE_APPROVER_PAIRING_TTL_MS;
  context.write(
    ({ db }) =>
      updateConfigMachineStateInDatabase<PairingState>(
        db,
        NODE_APPROVERS_PAIRING_STATE_KEY,
        () => ({ version: 1, nodeId: input.nodeId, code: input.code, expiresAtMs, failures: 0 }),
        input.nowMs,
      ),
    { operationLabel: "node-approvers.pair" },
  );
  return { expiresAtMs };
}

function cancelPairing(
  input: { code: string; nowMs: number },
  context: WorkerWriteOperationContext,
) {
  context.write(
    ({ db }) =>
      updateConfigMachineStateInDatabase<PairingState>(
        db,
        NODE_APPROVERS_PAIRING_STATE_KEY,
        (stored) => (stored?.code === input.code ? undefined : stored),
        input.nowMs,
      ),
    { operationLabel: "node-approvers.pair-cancel" },
  );
}

function pairingStatus(
  input: { code: string; nowMs: number },
  context: WorkerWriteOperationContext,
): NodeApproverPairingStatus {
  return context.write(
    ({ db }) => {
      const row = readConfigMachineStateRowInDatabase(db, NODE_APPROVERS_PAIRING_STATE_KEY);
      // SAFETY: this worker is the only writer of the pairing row.
      const pairing = row ? (JSON.parse(row.value_json) as PairingState) : undefined;
      if (pairing?.code !== input.code) {
        return { state: "gone" };
      }
      if (pairing.closed) {
        return pairing.closed.outcome === "enrolled"
          ? { state: "enrolled", approverId: pairing.closed.approverId }
          : { state: "failed" };
      }
      return pairing.expiresAtMs <= input.nowMs
        ? { state: "expired" }
        : { state: "open", expiresAtMs: pairing.expiresAtMs };
    },
    { operationLabel: "node-approvers.pair-status" },
  );
}

/** Enroll and close the pairing window in one write transaction. */
function enrollApprover(
  input: { nodeId: string; publicKey: string; mac: string; label?: string; nowMs: number },
  context: WorkerWriteOperationContext,
): NodeApproverEnrollResult {
  let approverId: string;
  try {
    approverId = approverIdForPublicKey(normalizeApproverPublicKey(input.publicKey));
  } catch {
    return { ok: false, reason: "approver public key is not a P-256 SPKI key" };
  }
  return context.write(
    ({ db }) => {
      let outcome: NodeApproverEnrollResult = { ok: false, reason: "no approver pairing is open" };
      let accepted = false;
      const approversRow = readConfigMachineStateRowInDatabase(db, NODE_APPROVERS_STATE_KEY);
      const current = normalizeState(
        // SAFETY: this worker is the only writer; normalizeState repairs older rows.
        approversRow ? (JSON.parse(approversRow.value_json) as ApproversState) : undefined,
      );
      const full =
        current.approvers.length >= MAX_APPROVERS &&
        !current.approvers.some((entry) => entry.id === approverId);
      updateConfigMachineStateInDatabase<PairingState>(
        db,
        NODE_APPROVERS_PAIRING_STATE_KEY,
        (pairing) => {
          if (!pairing || pairing.closed) {
            return pairing;
          }
          if (pairing.expiresAtMs <= input.nowMs) {
            return pairing;
          }
          if (pairing.nodeId !== input.nodeId) {
            return { ...pairing, closed: { outcome: "failed" } };
          }
          const expected = computeApproverEnrollMac({
            code: pairing.code,
            publicKey: input.publicKey,
            nodeId: pairing.nodeId,
          });
          if (!macMatches(expected, input.mac)) {
            const failures = pairing.failures + 1;
            outcome = { ok: false, reason: "approver pairing code does not match" };
            return failures >= NODE_APPROVER_PAIRING_MAX_FAILURES
              ? { ...pairing, failures, closed: { outcome: "failed" } }
              : { ...pairing, failures };
          }
          if (full) {
            // The window still closes: a valid code was spent.
            outcome = { ok: false, reason: "too many approvers enrolled; remove one first" };
            return { ...pairing, closed: { outcome: "failed" } };
          }
          accepted = true;
          return { ...pairing, closed: { outcome: "enrolled", approverId } };
        },
        input.nowMs,
      );
      if (!accepted) {
        return outcome;
      }
      let approver: ExecApprover | undefined;
      updateConfigMachineStateInDatabase<ApproversState>(
        db,
        NODE_APPROVERS_STATE_KEY,
        (stored) => {
          const result = addApprover(
            normalizeState(stored),
            input.publicKey,
            input.label,
            input.nowMs,
          );
          approver = result.approver;
          return { ...result.state, used: pruneUsed(result.state.used, input.nowMs) };
        },
        input.nowMs,
      );
      // SAFETY: the update callback assigns approver before it returns.
      return { ok: true, approver: approver as ExecApprover };
    },
    { operationLabel: "node-approvers.enroll" },
  );
}

/** Verify a relayed approval and burn its approvalId in the same transaction. */
function authorizeSignedApproval(
  input: {
    signature: ExecApprovalSignature;
    nodeId: string;
    request: SignedApprovalRequest;
    nowMs: number;
  },
  context: WorkerWriteOperationContext,
): SignedApprovalVerification {
  return context.write(
    ({ db }) => {
      let result: SignedApprovalVerification = { ok: false, reason: "no approvers enrolled" };
      updateConfigMachineStateInDatabase<ApproversState>(
        db,
        NODE_APPROVERS_STATE_KEY,
        (stored) => {
          if (!stored) {
            return undefined;
          }
          const state = normalizeState(stored);
          const used = pruneUsed(state.used, input.nowMs);
          result = verifySignedExecApproval({ ...input, approvers: state.approvers });
          if (!result.ok) {
            return stored;
          }
          if (Object.hasOwn(used, result.payload.approvalId)) {
            result = { ok: false, reason: "signed approval already used" };
            return stored;
          }
          Object.defineProperty(used, result.payload.approvalId, {
            value: result.payload.expiresAt,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          return { ...state, used };
        },
        input.nowMs,
      );
      return result;
    },
    { operationLabel: "node-approvers.authorize" },
  );
}

export const nodeApproverOperations = {
  "nodeApprovers.list": listApprovers,
  "nodeApprovers.add": addApproverOp,
  "nodeApprovers.remove": removeApprover,
  "nodeApprovers.pair": beginPairing,
  "nodeApprovers.pairCancel": cancelPairing,
  "nodeApprovers.pairStatus": pairingStatus,
  "nodeApprovers.enroll": enrollApprover,
  "nodeApprovers.authorize": authorizeSignedApproval,
};
