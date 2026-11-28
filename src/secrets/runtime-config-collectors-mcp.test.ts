/** Tests for MCP server env SecretRef assignment ownership. */
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { McpServerSchema } from "../config/zod-schema.mcp-server.js";
import { collectMcpServerEnvAssignments } from "./runtime-config-collectors-core.js";
import { createResolverContext } from "./runtime-shared.js";

const PASSWORD_REF = { source: "store", provider: "default", id: "SHOP_PASSWORD" } as const;

function collect(config: OpenClawConfig) {
  const context = createResolverContext({ sourceConfig: config, env: {} });
  collectMcpServerEnvAssignments({ config, defaults: undefined, context });
  return context;
}

describe("collectMcpServerEnvAssignments", () => {
  it("accepts SecretRef env values in the server schema", () => {
    expect(
      McpServerSchema.safeParse({ command: "shop-mcp", env: { PASSWORD: PASSWORD_REF, N: 1 } })
        .success,
    ).toBe(true);
  });

  it("assigns env SecretRefs to an isolated per-server capability owner", () => {
    const env: Record<string, unknown> = { PASSWORD: PASSWORD_REF, BASE_URL: "https://x.test" };
    const config = { mcp: { servers: { shop: { command: "shop-mcp", env } } } } as OpenClawConfig;
    const context = collect(config);

    expect(context.assignments).toHaveLength(1);
    expect(context.assignments[0]).toMatchObject({
      path: "mcp.servers.shop.env.PASSWORD",
      expected: "string",
      ownerKind: "capability",
      ownerId: "mcp-server:shop",
      requiredForGateway: false,
      disposition: "isolate",
    });
    context.assignments[0]?.apply("resolved");
    expect(env).toEqual({ PASSWORD: "resolved", BASE_URL: "https://x.test" });
  });

  it("leaves plain env template strings to their existing handling", () => {
    const config = {
      mcp: { servers: { shop: { command: "shop-mcp", env: { TOKEN: "${SHOP_TOKEN}" } } } },
    } as OpenClawConfig;
    expect(collect(config).assignments).toEqual([]);
  });

  it("skips refs on disabled servers with an inactive-surface warning", () => {
    const config = {
      mcp: {
        servers: { shop: { enabled: false, command: "shop-mcp", env: { PASSWORD: PASSWORD_REF } } },
      },
    } as OpenClawConfig;
    const context = collect(config);
    expect(context.assignments).toEqual([]);
    expect(context.warnings).toMatchObject([
      {
        code: "SECRETS_REF_IGNORED_INACTIVE_SURFACE",
        path: "mcp.servers.shop.env.PASSWORD",
      },
    ]);
  });
});
