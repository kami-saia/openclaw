import { z } from "zod";
import { isValidPortalIngressDomain } from "./gateway-portal-ingress.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isServiceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
    );
  } catch {
    return false;
  }
}

export const ServiceUrlSchema = z
  .string()
  .trim()
  .refine(isServiceUrl, "must be an https URL (http only for localhost testbeds)");

export const GatewayOpenClawIdConfigSchema = z.strictObject({
  enabled: z.boolean().optional(),
  protocol: z.enum(["v1", "v2"]).optional(),
  issuerUrl: ServiceUrlSchema.optional(),
  clientId: z.string().trim().min(1).max(128).optional(),
  discoveryUrl: ServiceUrlSchema.optional(),
  relayUrl: ServiceUrlSchema.optional(),
  relayUrls: z.array(ServiceUrlSchema).min(1).optional(),
  loaderDomain: z
    .string()
    .trim()
    .refine(isValidPortalIngressDomain, "must be a bare DNS domain")
    .optional(),
  ownerDeviceInactivityDays: z.number().int().min(1).max(3650).optional(),
  memberDeviceInactivityDays: z.number().int().min(1).max(3650).optional(),
});

/**
 * Relay access for already-paired devices: a tunnel child that admits only
 * paired device keys and live setup codes, reached through the one relay named
 * here. Off unless `enabled` is true; while off nothing starts or connects.
 */
export const GatewayPairedTunnelConfigSchema = z.strictObject({
  /** Default: false. */
  enabled: z.boolean().optional(),
  /** The only iroh relay in the tunnel endpoint's relay map. */
  relayUrl: ServiceUrlSchema.optional(),
  /** Loopback port serving only the relay access check (for a relay on another host). */
  relayAccessPort: z.number().int().min(1).max(65_535).optional(),
  /**
   * Endpoint id of a relay access bridge (`iroh:<hex>` or bare hex). The tunnel child
   * dials it through the relay and answers its access checks, so the relay host needs
   * no port forward into this machine.
   */
  relayAccessBridge: z
    .string()
    .trim()
    .regex(/^(?:iroh:)?[0-9a-f]{64}$/, "must be an iroh endpoint id (64 lowercase hex)")
    .optional(),
});
