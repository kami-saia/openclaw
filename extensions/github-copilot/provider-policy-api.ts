import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/core";
import type { ProviderResponseModelEquivalenceContext } from "openclaw/plugin-sdk/provider-model-types";
import { resolveCopilotThinkingLevelMap } from "./model-metadata.js";

// Copilot answers `claude-opus-5-5` for a requested `claude-opus-5.5`.
const VERSION_DOT = /(\d)\.(?=\d)/gu;

function normalizeCopilotModelSpelling(modelId: string): string {
  return modelId.trim().toLowerCase().replace(VERSION_DOT, "$1-");
}

/** Copilot reports dotted version ids with dashes; those name the same route. */
export function isResponseModelEquivalent({
  provider,
  requestedModelId,
  responseModelId,
}: ProviderResponseModelEquivalenceContext) {
  if (provider.trim().toLowerCase() !== "github-copilot") {
    return undefined;
  }
  const response = normalizeCopilotModelSpelling(responseModelId);
  if (!response) {
    return undefined;
  }
  return normalizeCopilotModelSpelling(requestedModelId) === response;
}

export function resolveThinkingProfile(context: ProviderDefaultThinkingPolicyContext) {
  if (context.provider.trim().toLowerCase() !== "github-copilot") {
    return null;
  }
  const thinkingLevelMap = resolveCopilotThinkingLevelMap(
    context.modelId,
    context.compat,
    context.api,
    context.params,
  );
  const extendedLevels = (["xhigh", "max"] as const).filter((id) => thinkingLevelMap?.[id]);

  return {
    levels: [
      { id: "off" as const },
      { id: "minimal" as const },
      { id: "low" as const },
      { id: "medium" as const },
      { id: "high" as const },
      ...extendedLevels.map((id) => ({ id })),
    ],
  };
}
