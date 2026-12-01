import { describe, expect, it, vi } from "vitest";
import { reconcileRemoteAccessServices } from "./server-remote-access-reconcile.js";

describe("reconcileRemoteAccessServices", () => {
  it("reconciles both services and logs a failure without throwing", async () => {
    const openclawIdService = { reconcileRuntimePolicy: vi.fn(async () => {}) };
    const pairedTunnelService = {
      reconcileRuntimePolicy: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const log = { warn: vi.fn() };
    expect(() =>
      reconcileRemoteAccessServices({ openclawIdService, pairedTunnelService }, log, "reload"),
    ).not.toThrow();
    expect(openclawIdService.reconcileRuntimePolicy).toHaveBeenCalledTimes(1);
    expect(pairedTunnelService.reconcileRuntimePolicy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        "Paired tunnel reload reconciliation failed: Error: boom",
      ),
    );
  });
});
