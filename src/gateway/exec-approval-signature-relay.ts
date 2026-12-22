// Phone-signed approval relay: the Gateway never verifies the signature (the
// signed-mode node does); it only checks the signed payload names this exact
// approval and decision, then hands it to the next system.run forward once.
import type { ExecApprovalDecision } from "../infra/exec-approvals.js";
import type { ExecApprovalSignature } from "../node-host/exec-approval-signature.js";

export type ExecApprovalSignatureRelay = ExecApprovalSignature;

type SignedFields = { approvalId: string; decision: string; expiresAt: number };

function readSignedFields(signature: ExecApprovalSignatureRelay): SignedFields | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(signature.payloadJSON);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  // SAFETY: non-null, non-array object checked above.
  const p = parsed as Record<string, unknown>;
  if (
    typeof p.approvalId !== "string" ||
    typeof p.decision !== "string" ||
    typeof p.expiresAt !== "number" ||
    !Number.isFinite(p.expiresAt)
  ) {
    return null;
  }
  return { approvalId: p.approvalId, decision: p.decision, expiresAt: p.expiresAt };
}

/** Returns a rejection reason, or null when the signature names this resolve. */
export function checkApprovalSignatureRelay(
  signature: ExecApprovalSignatureRelay,
  approvalId: string,
  decision: ExecApprovalDecision,
  nowMs = Date.now(),
): string | null {
  if (decision !== "allow-once" && decision !== "allow-always") {
    return "signature only accompanies an allow decision";
  }
  const fields = readSignedFields(signature);
  if (!fields) {
    return "signature payload malformed";
  }
  if (fields.approvalId !== approvalId) {
    return "signature names a different approval";
  }
  if (fields.decision !== decision) {
    return "signature names a different decision";
  }
  if (fields.expiresAt <= nowMs) {
    return "signature expired";
  }
  return null;
}

/** Process-local, consume-once; a Gateway restart means re-approving. */
export class ExecApprovalSignatureRelayStore {
  private readonly entries = new Map<
    string,
    { signature: ExecApprovalSignatureRelay; expiresAt: number }
  >();

  put(recordId: string, signature: ExecApprovalSignatureRelay, nowMs = Date.now()): void {
    this.prune(nowMs);
    const fields = readSignedFields(signature);
    if (fields && fields.approvalId === recordId && fields.expiresAt > nowMs) {
      this.entries.set(recordId, { signature, expiresAt: fields.expiresAt });
    }
  }

  take(recordId: string, nowMs = Date.now()): ExecApprovalSignatureRelay | null {
    const entry = this.entries.get(recordId);
    this.entries.delete(recordId);
    return entry && entry.expiresAt > nowMs ? entry.signature : null;
  }

  private prune(nowMs: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(id);
      }
    }
  }
}
