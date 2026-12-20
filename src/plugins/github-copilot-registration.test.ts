import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPluginRegisterSyncInRegistry } from "./loader-module-runtime.js";
import { createPluginRecord } from "./loader-records.js";
import { loadPluginManifest } from "./manifest.js";
import { createTestPluginRegistry } from "./registry-runtime.test-helpers.js";
import { disposePluginRegistryInstances, resetPluginRuntimeStateForTest } from "./runtime.js";
import type { OpenClawPluginDefinition } from "./types.js";

describe("github-copilot plugin host registration", () => {
  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });

  it("registers the shared provider before the v2 decision provider and auxiliary providers", async () => {
    const pluginDir = fileURLToPath(new URL("../../extensions/github-copilot/", import.meta.url));
    const manifestResult = loadPluginManifest(pluginDir);
    if (!manifestResult.ok) {
      throw new Error(manifestResult.error);
    }

    const mod = await vi.importActual<{ default: OpenClawPluginDefinition }>(
      "../../extensions/github-copilot/index.js",
    );
    const plugin = mod.default;
    const builder = createTestPluginRegistry();
    const record = createPluginRecord({
      id: manifestResult.manifest.id,
      name: plugin.name,
      source: fileURLToPath(new URL("../../extensions/github-copilot/index.ts", import.meta.url)),
      origin: "bundled",
      enabled: true,
      configSchema: false,
      contracts: manifestResult.manifest.contracts,
    });
    const api = builder.createApi(record, { config: {} });

    try {
      runPluginRegisterSyncInRegistry(
        (registration) => {
          plugin.register?.(registration);
        },
        api,
        builder.registry,
        record.id,
      );

      expect(builder.registry.diagnostics.filter((entry) => entry.level === "error")).toEqual([]);
      expect(builder.registry.providers.map((entry) => entry.provider.id)).toContain(
        "github-copilot",
      );
      expect(builder.registry.decisionProviders.map((entry) => entry.host.provider.id)).toContain(
        "github-copilot",
      );
      expect(builder.registry.imageGenerationProviders.map((entry) => entry.provider.id)).toContain(
        "github-copilot",
      );
      expect(builder.registry.embeddingProviders.map((entry) => entry.provider.id)).toContain(
        "github-copilot",
      );
      expect(builder.registry.services.map((entry) => entry.id)).toContain(
        "decisions:github-copilot",
      );
    } finally {
      await disposePluginRegistryInstances(builder.registry);
    }
  });
});
