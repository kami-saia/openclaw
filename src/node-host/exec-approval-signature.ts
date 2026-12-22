/**
 * Phone-signed exec approvals ("signed" approvals mode).
 *
 * The approver signs the exact payload bytes; this node verifies the bytes
 * before parsing them, then checks every field against its own view of the
 * request. A Gateway can relay a signature but cannot mint or widen one.
 */
import crypto from "node:crypto";
import type { SystemRunApprovalBinding } from "../infra/exec-approvals-core.js";
import {
  buildSystemRunApprovalBinding,
  matchSystemRunApprovalBinding,
} from "../infra/system-run-approval-binding.js";

export const SIGNED_APPROVAL_PAYLOAD_VERSION = 1;
export const SIGNED_APPROVAL_MAX_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_MS = 30_000;
const MAX_PAYLOAD_BYTES = 64 * 1024;

export type ExecApprovalSignature = {
  approverId: string;
  /** UTF-8 JSON exactly as signed by the approver. */
  payloadJSON: string;
  /** Base64 DER-encoded ECDSA P-256 / SHA-256 signature over payloadJSON. */
  signature: string;
};

export type ExecApprover = {
  id: string;
  /** Base64 DER SubjectPublicKeyInfo of a P-256 key. */
  publicKey: string;
  label?: string;
  addedAtMs: number;
};

export type SignedApprovalDecision = "allow-once" | "allow-always";

export type SignedApprovalPayload = {
  v: typeof SIGNED_APPROVAL_PAYLOAD_VERSION;
  nodeId: string;
  approvalId: string;
  decision: SignedApprovalDecision;
  binding: SystemRunApprovalBinding;
  mutableFileOperand?: unknown;
  expiresAt: number;
};

export type SignedApprovalRequest = {
  argv: string[];
  cwd?: string | null;
  agentId?: string | null;
  sessionKey?: string | null;
  env?: Record<string, string>;
  mutableFileOperand?: unknown;
};

export type SignedApprovalVerification =
  | { ok: true; payload: SignedApprovalPayload; approverId: string }
  | { ok: false; reason: string };

function fail(reason: string): SignedApprovalVerification {
  return { ok: false, reason };
}

export function parseExecApprovalSignature(value: unknown): ExecApprovalSignature | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  // SAFETY: non-null, non-array object checked above.
  const { approverId, payloadJSON, signature } = value as Record<string, unknown>;
  if (
    typeof approverId !== "string" ||
    !approverId ||
    typeof payloadJSON !== "string" ||
    !payloadJSON ||
    typeof signature !== "string" ||
    !signature
  ) {
    return null;
  }
  return { approverId, payloadJSON, signature };
}

function loadP256PublicKey(publicKey: string): crypto.KeyObject {
  const key = crypto.createPublicKey({
    key: Buffer.from(publicKey, "base64"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("approver key must be an ECDSA P-256 public key");
  }
  return key;
}

export function verifyApproverSignature(
  publicKey: string,
  payloadJSON: string,
  signature: string,
): boolean {
  try {
    return crypto.verify(
      "sha256",
      Buffer.from(payloadJSON, "utf8"),
      { key: loadP256PublicKey(publicKey), dsaEncoding: "der" },
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

/** Throws on anything other than a well-formed P-256 SPKI key. */
export function normalizeApproverPublicKey(publicKey: string): string {
  return loadP256PublicKey(publicKey).export({ format: "der", type: "spki" }).toString("base64");
}

export function approverIdForPublicKey(publicKey: string): string {
  return crypto
    .createHash("sha256")
    .update(Buffer.from(publicKey, "base64"))
    .digest("hex")
    .slice(0, 32);
}

function parsePayload(payloadJSON: string): SignedApprovalPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJSON);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  // SAFETY: non-null, non-array object checked above.
  const p = parsed as Record<string, unknown>;
  // SAFETY: nullish, type and argv are all checked before use below.
  const binding = p.binding as Record<string, unknown> | null | undefined;
  if (
    p.v !== SIGNED_APPROVAL_PAYLOAD_VERSION ||
    typeof p.nodeId !== "string" ||
    typeof p.approvalId !== "string" ||
    !p.approvalId ||
    (p.decision !== "allow-once" && p.decision !== "allow-always") ||
    typeof p.expiresAt !== "number" ||
    !Number.isFinite(p.expiresAt) ||
    !binding ||
    typeof binding !== "object" ||
    !Array.isArray(binding.argv)
  ) {
    return null;
  }
  // SAFETY: every required payload field was checked above.
  return parsed as SignedApprovalPayload;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value && typeof value === "object") {
    // SAFETY: non-null, non-array object checked above.
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
  }
  return JSON.stringify(value ?? null);
}

/**
 * Verify a relayed signature against pinned approvers and this node's own view
 * of the request. Replay is not checked here; the caller consumes approvalId.
 */
export function verifySignedExecApproval(params: {
  signature: ExecApprovalSignature;
  approvers: readonly ExecApprover[];
  nodeId: string;
  request: SignedApprovalRequest;
  nowMs: number;
}): SignedApprovalVerification {
  const { signature, request } = params;
  if (Buffer.byteLength(signature.payloadJSON, "utf8") > MAX_PAYLOAD_BYTES) {
    return fail("signed approval payload too large");
  }
  const approver = params.approvers.find((entry) => entry.id === signature.approverId);
  if (!approver) {
    return fail("approver is not enrolled on this node");
  }
  if (!verifyApproverSignature(approver.publicKey, signature.payloadJSON, signature.signature)) {
    return fail("approval signature does not verify");
  }
  const payload = parsePayload(signature.payloadJSON);
  if (!payload) {
    return fail("signed approval payload is malformed");
  }
  if (!params.nodeId || payload.nodeId !== params.nodeId) {
    return fail("signed approval is for a different node");
  }
  if (payload.expiresAt <= params.nowMs) {
    return fail("signed approval expired");
  }
  if (payload.expiresAt > params.nowMs + SIGNED_APPROVAL_MAX_TTL_MS + CLOCK_SKEW_MS) {
    return fail("signed approval lifetime too long");
  }
  const actual = buildSystemRunApprovalBinding({
    argv: request.argv,
    cwd: request.cwd,
    agentId: request.agentId,
    sessionKey: request.sessionKey,
    env: request.env,
  });
  const match = matchSystemRunApprovalBinding({
    expected: payload.binding,
    actual: actual.binding,
    actualEnvKeys: actual.envKeys,
  });
  if (!match.ok) {
    return fail("signed approval binding mismatch: " + match.message);
  }
  if (canonical(payload.mutableFileOperand) !== canonical(request.mutableFileOperand)) {
    return fail("signed approval file operand mismatch");
  }
  return { ok: true, payload, approverId: approver.id };
}
