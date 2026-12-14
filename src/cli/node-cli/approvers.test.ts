import { Command } from "commander";
import { beforeEach, expect, it, vi } from "vitest";
import { formatApproverPairingUri, registerNodeApproversCli } from "./approvers.js";

const mocks = vi.hoisted(() => ({
  defaultRuntime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
  writeRuntimeJson: vi.fn(),
  loadApproverNodeId: vi.fn(async () => "node-a" as string | undefined),
  listNodeApprovers: vi.fn(),
  addNodeApprover: vi.fn(),
  removeNodeApprover: vi.fn(),
  beginNodeApproverPairing: vi.fn(),
  cancelNodeApproverPairing: vi.fn(),
  getNodeApproverPairingStatus: vi.fn(),
  renderQrTerminal: vi.fn(async (text: string) => `QR:${text}`),
}));
// mock-isolation: Capture output without touching the test process.
vi.mock("../../runtime.js", () => ({
  defaultRuntime: mocks.defaultRuntime,
  writeRuntimeJson: mocks.writeRuntimeJson,
}));
// mock-isolation: Node identity is a fixture, never the operator's saved node.
vi.mock("../../node-host/approver-node-id.js", () => ({
  loadApproverNodeId: mocks.loadApproverNodeId,
}));
// mock-isolation: Store behaviour is covered by node-approvers.test.ts against the real worker.
vi.mock("../../node-host/node-approvers.js", () => mocks);
// mock-isolation: QR rendering is covered by qr-terminal tests.
vi.mock("../../media/qr-terminal.js", () => ({ renderQrTerminal: mocks.renderQrTerminal }));

function run(...args: string[]) {
  const quiet = () => undefined;
  const program = new Command().exitOverride();
  program.configureOutput({ writeErr: quiet, writeOut: quiet });
  registerNodeApproversCli(program.command("node"));
  return program.parseAsync(["node", "approvers", ...args], { from: "user" });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("encodes node id and code in the pairing URI", () => {
  const uri = new URL(formatApproverPairingUri({ nodeId: "node a", code: "c0d-e_" }));
  expect(uri.protocol).toBe("openclaw-approver:");
  expect(uri.searchParams.get("node")).toBe("node a");
  expect(uri.searchParams.get("code")).toBe("c0d-e_");
});

it("pair prints a QR and reports the key the phone actually enrolled", async () => {
  mocks.beginNodeApproverPairing.mockResolvedValue({
    code: "abc",
    expiresAtMs: Date.now() + 60_000,
  });
  mocks.getNodeApproverPairingStatus
    .mockResolvedValueOnce({ state: "open", expiresAtMs: Date.now() + 60_000 })
    .mockResolvedValueOnce({ state: "enrolled", approverId: "new" });
  // A concurrent \`add\` must not be mistaken for the phone.
  mocks.listNodeApprovers.mockResolvedValue([
    { id: "other", label: "Desk", addedAtMs: 3, publicKey: "k2" },
    { id: "new", label: "Pixel", addedAtMs: 2, publicKey: "k1" },
  ]);
  await run("pair");
  expect(mocks.beginNodeApproverPairing).toHaveBeenCalledWith({ nodeId: "node-a" });
  expect(mocks.renderQrTerminal.mock.calls[0]?.[0]).toContain("code=abc");
  expect(mocks.defaultRuntime.log).toHaveBeenCalledWith("Approver Pixel pinned.");
  expect(mocks.cancelNodeApproverPairing).toHaveBeenCalledWith({ code: "abc" });
}, 10_000);

it("pair --json emits the pairing URI before waiting", async () => {
  mocks.beginNodeApproverPairing.mockResolvedValue({ code: "abc", expiresAtMs: 99 });
  mocks.getNodeApproverPairingStatus.mockResolvedValue({ state: "enrolled", approverId: "new" });
  mocks.listNodeApprovers.mockResolvedValue([]);
  await run("pair", "--json");
  expect(mocks.writeRuntimeJson.mock.calls[0]?.[1]).toEqual({
    uri: expect.stringContaining("code=abc"),
    nodeId: "node-a",
    expiresAtMs: 99,
  });
  expect(mocks.renderQrTerminal).not.toHaveBeenCalled();
});

it.each([
  ["expired", "approver pairing expired"],
  ["failed", "approver pairing failed"],
  ["gone", "approver pairing replaced by a newer pair"],
] as const)("pair stops at once when the window is %s", async (state, message) => {
  mocks.beginNodeApproverPairing.mockResolvedValue({
    code: "abc",
    expiresAtMs: Date.now() + 60_000,
  });
  mocks.getNodeApproverPairingStatus.mockResolvedValue({ state });
  await expect(run("pair")).rejects.toThrow(message);
  expect(mocks.cancelNodeApproverPairing).toHaveBeenCalledWith({ code: "abc" });
});

it("pair refuses before a node identity exists", async () => {
  mocks.loadApproverNodeId.mockResolvedValueOnce(undefined);
  await expect(run("pair")).rejects.toThrow("no node host identity");
  expect(mocks.beginNodeApproverPairing).not.toHaveBeenCalled();
});

it("add, list and remove go through the store", async () => {
  mocks.addNodeApprover.mockResolvedValue({
    id: "id1",
    label: "Desk",
    addedAtMs: 0,
    publicKey: "k",
  });
  await run("add", "--public-key", "k", "--label", "Desk");
  expect(mocks.addNodeApprover).toHaveBeenCalledWith({ publicKey: "k", label: "Desk" });

  mocks.listNodeApprovers.mockResolvedValue([
    { id: "id1", label: "Desk", addedAtMs: 0, publicKey: "k" },
  ]);
  await run("list", "--json");
  expect(mocks.writeRuntimeJson).toHaveBeenLastCalledWith(
    mocks.defaultRuntime,
    { approvers: [expect.objectContaining({ id: "id1" })] },
    0,
  );

  mocks.removeNodeApprover.mockResolvedValue(true);
  await run("remove", "id1");
  expect(mocks.removeNodeApprover).toHaveBeenCalledWith({ id: "id1" });
  mocks.removeNodeApprover.mockResolvedValue(false);
  await expect(run("remove", "nope")).rejects.toThrow("no approver with id nope");
});
