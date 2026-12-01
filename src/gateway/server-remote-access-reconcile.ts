type RemoteAccessService = { reconcileRuntimePolicy(): Promise<void> };

/**
 * Starts or re-applies the relay-backed remote access services. Each service owns its
 * own queue and stop handle, so callers fire and forget; failures are logged, never thrown.
 */
export function reconcileRemoteAccessServices(
  runtime: { openclawIdService: RemoteAccessService; pairedTunnelService: RemoteAccessService },
  log: { warn(message: string): void },
  phase: "startup" | "reload",
): void {
  const services = [
    ["OpenClaw ID", runtime.openclawIdService],
    ["Paired tunnel", runtime.pairedTunnelService],
  ] as const;
  for (const [label, service] of services) {
    void service.reconcileRuntimePolicy().catch((error: unknown) => {
      log.warn(`${label} ${phase} reconciliation failed: ${String(error)}`);
    });
  }
}
