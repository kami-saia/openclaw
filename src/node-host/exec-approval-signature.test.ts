/** Forgery matrix for phone-signed exec approvals. */
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkApprovalSignatureRelay,
  ExecApprovalSignatureRelayStore,
} from "../gateway/exec-approval-signature-relay.js";
import { buildSystemRunApprovalBinding } from "../infra/system-run-approval-binding.js";
import {
  approverIdForPublicKey,
  normalizeApproverPublicKey,
  verifySignedExecApproval,
  type ExecApprover,
} from "./exec-approval-signature.js";
import { applySignedExecApprovalGate } from "./exec-approvals-signed-gate.js";

const NOW = 1_800_000_000_000;
const NODE_ID = "node-a";

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const approver: ExecApprover = {
    id: approverIdForPublicKey(spki),
    publicKey: spki,
    addedAtMs: 0,
  };
  return { privateKey, approver };
}

const request = { argv: ["echo", "ok"], cwd: "/tmp", agentId: "main", sessionKey: "s1" };

function payload(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    v: 1,
    nodeId: NODE_ID,
    approvalId: "ap-1",
    decision: "allow-once",
    binding: buildSystemRunApprovalBinding(request).binding,
    expiresAt: NOW + 60_000,
    ...overrides,
  });
}

function sign(privateKey: crypto.KeyObject, payloadJSON: string) {
  return crypto.sign("sha256", Buffer.from(payloadJSON), { key: privateKey, dsaEncoding: "der" });
}

describe("verifySignedExecApproval", () => {
  const { privateKey, approver } = keypair();
  const verify = (
    payloadJSON: string,
    overrides: Partial<Parameters<typeof verifySignedExecApproval>[0]> = {},
  ) =>
    verifySignedExecApproval({
      signature: {
        approverId: approver.id,
        payloadJSON,
        signature: sign(privateKey, payloadJSON).toString("base64"),
      },
      approvers: [approver],
      nodeId: NODE_ID,
      request,
      nowMs: NOW,
      ...overrides,
    });

  it("accepts a well-formed approval for this exact request", () => {
    const result = verify(payload());
    expect(result).toMatchObject({ ok: true, approverId: approver.id });
  });

  it.each([
    ["different node", { nodeId: "node-b" }, "different node"],
    ["expired", { expiresAt: NOW - 1 }, "expired"],
    ["lifetime too long", { expiresAt: NOW + 60 * 60_000 }, "lifetime too long"],
    ["wrong version", { v: 2 }, "malformed"],
    ["bad decision", { decision: "allow-forever" }, "malformed"],
    [
      "different argv",
      { binding: buildSystemRunApprovalBinding({ ...request, argv: ["rm", "-rf", "/"] }).binding },
      "binding mismatch",
    ],
    [
      "different cwd",
      { binding: buildSystemRunApprovalBinding({ ...request, cwd: "/" }).binding },
      "binding mismatch",
    ],
    [
      "different session",
      { binding: buildSystemRunApprovalBinding({ ...request, sessionKey: "s2" }).binding },
      "binding mismatch",
    ],
    [
      "file operand added",
      { mutableFileOperand: { argvIndex: 1, path: "/x", sha256: "a" } },
      "file operand",
    ],
  ])("rejects %s", (_label, overrides, reason) => {
    const result = verify(payload(overrides));
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toContain(reason);
  });

  it("rejects a valid signature from a key that is not enrolled", () => {
    const stranger = keypair();
    const payloadJSON = payload();
    const result = verifySignedExecApproval({
      signature: {
        approverId: approver.id,
        payloadJSON,
        signature: sign(stranger.privateKey, payloadJSON).toString("base64"),
      },
      approvers: [approver],
      nodeId: NODE_ID,
      request,
      nowMs: NOW,
    });
    expect(result).toEqual({ ok: false, reason: "approval signature does not verify" });
  });

  it("rejects an unknown approver id", () => {
    const result = verify(payload(), { approvers: [] });
    expect(result).toEqual({ ok: false, reason: "approver is not enrolled on this node" });
  });

  it("rejects payload bytes edited after signing", () => {
    const payloadJSON = payload();
    const result = verifySignedExecApproval({
      signature: {
        approverId: approver.id,
        payloadJSON: payloadJSON.replace("allow-once", "allow-always"),
        signature: sign(privateKey, payloadJSON).toString("base64"),
      },
      approvers: [approver],
      nodeId: NODE_ID,
      request,
      nowMs: NOW,
    });
    expect(result).toEqual({ ok: false, reason: "approval signature does not verify" });
  });

  it("rejects the request's env when the approval bound none", () => {
    const result = verify(payload(), { request: { ...request, env: { FOO: "1" } } });
    expect(result.ok).toBe(false);
  });

  it("accepts only P-256 approver keys", () => {
    const ed = crypto.generateKeyPairSync("ed25519").publicKey;
    expect(() =>
      normalizeApproverPublicKey(ed.export({ format: "der", type: "spki" }).toString("base64")),
    ).toThrow(/P-256/);
  });
});

describe("applySignedExecApprovalGate", () => {
  const base = { command: ["echo", "ok"], agentId: "main", sessionKey: "s1" };
  const never = async () => {
    throw new Error("authorizer must not run");
  };

  it("passes params through untouched outside signed mode", async () => {
    const params = { ...base, approved: true, approvalDecision: "allow-always" };
    for (const mode of [undefined, "gateway", "local"] as const) {
      const result = await applySignedExecApprovalGate({
        params,
        mode,
        nodeId: NODE_ID,
        authorize: never,
      });
      expect(result).toEqual({ ok: true, params, verifiedDecision: null });
    }
  });

  it("strips Gateway-asserted approval without a signature", async () => {
    const result = await applySignedExecApprovalGate({
      params: {
        ...base,
        approved: true,
        approvalDecision: "allow-always",
        approvalSource: "auto-review",
      },
      mode: "signed",
      nodeId: NODE_ID,
      authorize: never,
    });
    expect(result).toEqual({ ok: true, params: base, verifiedDecision: null });
  });

  it("refuses raw env overrides", async () => {
    const result = await applySignedExecApprovalGate({
      params: { ...base, env: { PATH: "/evil" } },
      mode: "signed",
      nodeId: NODE_ID,
      authorize: never,
    });
    expect(result.ok).toBe(false);
  });

  it("refuses a malformed signature", async () => {
    const result = await applySignedExecApprovalGate({
      params: { ...base, approvalSignature: { approverId: "x" } },
      mode: "signed",
      nodeId: NODE_ID,
      authorize: never,
    });
    expect(result).toEqual({
      ok: false,
      message: "SYSTEM_RUN_DENIED: malformed approval signature",
    });
  });

  it("uses the signed decision, never the Gateway's", async () => {
    const result = await applySignedExecApprovalGate({
      params: {
        ...base,
        approved: true,
        approvalDecision: "allow-always",
        approvalSignature: { approverId: "a", payloadJSON: "{}", signature: "AA==" },
      },
      mode: "signed",
      nodeId: NODE_ID,
      authorize: async (input) => {
        expect(input.nodeId).toBe(NODE_ID);
        expect(input.request.argv).toEqual(base.command);
        return {
          ok: true,
          approverId: "a",
          payload: {
            v: 1,
            nodeId: NODE_ID,
            approvalId: "ap",
            decision: "allow-once",
            binding: buildSystemRunApprovalBinding({ argv: base.command }).binding,
            expiresAt: NOW,
          },
        };
      },
    });
    expect(result).toEqual({
      ok: true,
      params: { ...base, approvalDecision: "allow-once" },
      verifiedDecision: "allow-once",
    });
  });

  it("denies when the authorizer rejects", async () => {
    const result = await applySignedExecApprovalGate({
      params: {
        ...base,
        approvalSignature: { approverId: "a", payloadJSON: "{}", signature: "AA==" },
      },
      mode: "signed",
      nodeId: NODE_ID,
      authorize: async () => ({ ok: false, reason: "signed approval already used" }),
    });
    expect(result).toEqual({
      ok: false,
      message: "SYSTEM_RUN_DENIED: signed approval already used",
    });
  });

  it("refuses unsigned executionContext overrides in signed mode", async () => {
    const result = await applySignedExecApprovalGate({
      params: {
        ...base,
        executionContext: { subagent: true },
      },
      mode: "signed",
      nodeId: NODE_ID,
    });
    expect(result).toEqual({
      ok: false,
      message: "SYSTEM_RUN_DENIED: executionContext overrides are refused in signed approvals mode",
    });
  });

  it("cross-checks Eyrie fixture through gateway relay and node verification, and fails closed on U+0085 whitespace mismatch", () => {
    const relay = new ExecApprovalSignatureRelayStore();
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const spkiB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const approverId = approverIdForPublicKey(spkiB64);
    const now = 1_800_000_000_000;
    // Matches Eyrie core/src/approver_tests.rs dump_cross_check_fixture.
    const fixtureRequest = {
      argv: ["ls\u202ex", " a ", "b\nc"],
      cwd: "  /tmp/x ",
      agentId: " main ",
      sessionKey: "agent:main:main",
      mutableFileOperand: { argvIndex: 1, path: "/p", sha256: "ab" },
    };
    const binding = buildSystemRunApprovalBinding(fixtureRequest).binding;
    const payloadJSON = JSON.stringify({
      v: 1,
      nodeId: NODE_ID,
      approvalId: "eyrie-cross-1",
      decision: "allow-once",
      binding,
      mutableFileOperand: fixtureRequest.mutableFileOperand,
      expiresAt: now + 300_000,
    });
    const sig = {
      approverId,
      payloadJSON,
      signature: crypto
        .sign("sha256", Buffer.from(payloadJSON), { key: privateKey, dsaEncoding: "der" })
        .toString("base64"),
    };

    expect(checkApprovalSignatureRelay(sig, "eyrie-cross-1", "allow-once", now)).toBeNull();
    relay.put("eyrie-cross-1", sig, now);
    const forwarded = relay.take("eyrie-cross-1", now);
    expect(forwarded).toEqual(sig);
    expect(relay.take("eyrie-cross-1", now)).toBeNull();

    const ok = verifySignedExecApproval({
      signature: forwarded!,
      nodeId: NODE_ID,
      request: fixtureRequest,
      approvers: [{ id: approverId, publicKey: spkiB64, addedAtMs: 0 }],
      nowMs: now,
    });
    expect(ok).toMatchObject({ ok: true, approverId });

    // Rust trim() strips U+0085 (NEL) whereas JS String.prototype.trim() does not:
    // if a phone signs a NEL-trimmed cwd while the node keeps NEL, verification fails closed.
    const nelRequest = { ...fixtureRequest, cwd: "\u0085/tmp/x" };
    const rustTrimmedPayload = JSON.stringify({
      v: 1,
      nodeId: NODE_ID,
      approvalId: "eyrie-nel-1",
      decision: "allow-once",
      binding: buildSystemRunApprovalBinding({ ...fixtureRequest, cwd: "/tmp/x" }).binding,
      mutableFileOperand: fixtureRequest.mutableFileOperand,
      expiresAt: now + 300_000,
    });
    const nelSig = {
      approverId,
      payloadJSON: rustTrimmedPayload,
      signature: crypto
        .sign("sha256", Buffer.from(rustTrimmedPayload), { key: privateKey, dsaEncoding: "der" })
        .toString("base64"),
    };
    expect(checkApprovalSignatureRelay(nelSig, "eyrie-nel-1", "allow-once", now)).toBeNull();
    relay.put("eyrie-nel-1", nelSig, now);
    const nelVerdict = verifySignedExecApproval({
      signature: relay.take("eyrie-nel-1", now)!,
      nodeId: NODE_ID,
      request: nelRequest,
      approvers: [{ id: approverId, publicKey: spkiB64, addedAtMs: 0 }],
      nowMs: now,
    });
    expect(nelVerdict).toEqual({
      ok: false,
      reason: expect.stringContaining("signed approval binding mismatch"),
    });
  });
});
