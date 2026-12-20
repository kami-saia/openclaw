import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import { describe, expect, it } from "vitest";
import { GITHUB_COPILOT_CHAT_MANIFEST_CATALOG } from "./model-metadata.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

describe("GitHub Copilot bundled model catalog", () => {
  it.each([
    ["claude-sonnet-5.5", "Claude Sonnet 5.5"],
    ["claude-opus-5.5", "Claude Opus 5.5"],
  ])("includes %s in the bundled provider catalog", (id, name) => {
    const { models } = buildManifestModelProviderConfig({
      providerId: "github-copilot",
      catalog: GITHUB_COPILOT_CHAT_MANIFEST_CATALOG,
    });
    expect(models.find((model) => model.id === "microsoft-decision-1-1")).toBeUndefined();

    expect(models.find((model) => model.id === id)).toMatchObject({
      id,
      name,
      api: "anthropic-messages",
      reasoning: true,
      input: ["text", "image"],
      compat: { codeMode: "capable" },
    });
  });

  it("declares microsoft-decision-1-1 as a decision-only System One model and exports provider contracts", () => {
    const rawModels = manifest.modelCatalog.providers["github-copilot"].models;
    const decision = rawModels.find((model) => model.id === "microsoft-decision-1-1");
    expect(decision).toMatchObject({
      id: "microsoft-decision-1-1",
      inference: {
        chat: false,
        decision: { protocol: "typesafe-systemone", input: ["text"] },
      },
    });
    expect(manifest.contracts).toMatchObject({
      decisionProviders: ["github-copilot"],
      imageGenerationProviders: ["github-copilot"],
    });
  });
});
