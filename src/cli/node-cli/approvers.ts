/** openclaw node approvers: pin the phone keys that may sign exec approvals for this node. */
import type { Command } from "commander";
import { loadApproverNodeId } from "../../node-host/approver-node-id.js";
import { defaultRuntime, writeRuntimeJson } from "../../runtime.js";
import { ExpectedCliError } from "../expected-cli-error.js";

const PAIR_POLL_MS = 1_000;

function fail(message: string): never {
  throw new ExpectedCliError({ message, humanOutput: message, machineOutput: message });
}

/** Scanned by Eyrie; the code never leaves this machine except through the camera. */
export function formatApproverPairingUri(params: { nodeId: string; code: string }): string {
  const query = new URLSearchParams({ v: "1", node: params.nodeId, code: params.code });
  return `openclaw-approver://pair?${query.toString()}`;
}

async function requireNodeId(): Promise<string> {
  const nodeId = await loadApproverNodeId();
  return nodeId ?? fail("no node host identity found (run `openclaw node run` once first)");
}

async function runPair(opts: { json?: boolean }) {
  const approvers = await import("../../node-host/node-approvers.js");
  const nodeId = await requireNodeId();
  const { code, expiresAtMs } = await approvers.beginNodeApproverPairing({ nodeId });
  const uri = formatApproverPairingUri({ nodeId, code });
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  try {
    if (opts.json) {
      writeRuntimeJson(defaultRuntime, { uri, nodeId, expiresAtMs }, 0);
    } else {
      const { renderQrTerminal } = await import("../../media/qr-terminal.js");
      defaultRuntime.log((await renderQrTerminal(uri, { small: true })).trimEnd());
      defaultRuntime.log(`Scan with Eyrie. Expires ${new Date(expiresAtMs).toLocaleTimeString()}.`);
    }
    while (!controller.signal.aborted) {
      const status = await approvers.getNodeApproverPairingStatus({ code });
      if (status.state === "enrolled") {
        const added = (await approvers.listNodeApprovers()).find(
          (entry) => entry.id === status.approverId,
        );
        const name = added?.label ?? status.approverId;
        if (opts.json) {
          writeRuntimeJson(
            defaultRuntime,
            { approver: { id: status.approverId, label: added?.label ?? null } },
            0,
          );
        } else {
          defaultRuntime.log(`Approver ${name} pinned.`);
        }
        return;
      }
      if (status.state !== "open") {
        fail(
          status.state === "gone"
            ? "approver pairing replaced by a newer pair"
            : `approver pairing ${status.state}`,
        );
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, PAIR_POLL_MS);
      });
    }
    fail("approver pairing cancelled");
  } finally {
    process.off("SIGINT", onSigint);
    // Single-use either way: never leave a live code behind.
    await approvers.cancelNodeApproverPairing({ code });
  }
}

export function registerNodeApproversCli(node: Command) {
  const cmd = node
    .command("approvers")
    .description("Manage phone keys that sign exec approvals (signed approvals mode)");
  cmd
    .command("pair")
    .description("Show a one-time QR for Eyrie; waits until a key is pinned or 5 minutes pass")
    .option("--json", "Output JSON", false)
    .action(async (opts: { json?: boolean }) => await runPair(opts));
  cmd
    .command("add")
    .description("Pin a P-256 public key directly (base64 DER SPKI)")
    .requiredOption("--public-key <spki>", "Base64 DER SubjectPublicKeyInfo")
    .option("--label <label>", "Label shown in approvers list")
    .option("--json", "Output JSON", false)
    .action(async (opts: { publicKey: string; label?: string; json?: boolean }) => {
      const { addNodeApprover } = await import("../../node-host/node-approvers.js");
      const approver = await addNodeApprover({ publicKey: opts.publicKey, label: opts.label });
      if (opts.json) {
        writeRuntimeJson(defaultRuntime, { approver }, 0);
        return;
      }
      defaultRuntime.log(`Approver ${approver.label ?? approver.id} pinned (${approver.id}).`);
    });
  cmd
    .command("list")
    .description("List pinned approver keys")
    .option("--json", "Output JSON", false)
    .action(async (opts: { json?: boolean }) => {
      const { listNodeApprovers } = await import("../../node-host/node-approvers.js");
      const approvers = await listNodeApprovers();
      if (opts.json) {
        writeRuntimeJson(defaultRuntime, { approvers }, 0);
        return;
      }
      if (approvers.length === 0) {
        defaultRuntime.log("No approvers pinned.");
        return;
      }
      for (const entry of approvers) {
        const added = new Date(entry.addedAtMs).toISOString();
        defaultRuntime.log(`${entry.id}  ${entry.label ?? "-"}  ${added}`);
      }
    });
  cmd
    .command("remove")
    .description("Unpin an approver key")
    .argument("<id>", "Approver id from approvers list")
    .action(async (id: string) => {
      const { removeNodeApprover } = await import("../../node-host/node-approvers.js");
      if (!(await removeNodeApprover({ id }))) {
        fail(`no approver with id ${id}`);
      }
      defaultRuntime.log(`Approver ${id} removed.`);
    });
}
