// FORK: GitHub Copilot DecisionProviderV2 for /v1/systemone (microsoft-decision-1-1)
import type { DecisionProviderV2 } from "openclaw/plugin-sdk/decisions";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { PROVIDER_ID } from "./models.js";

const loadRuntime = createLazyRuntimeModule(() => import("./decision-provider.runtime.js"));

export function buildGithubCopilotDecisionProvider(): DecisionProviderV2 {
  return {
    id: PROVIDER_ID,
    contractVersion: 2,
    async evaluate(batch, context) {
      context.signal.throwIfAborted();
      const { evaluateGithubCopilotDecision } = await loadRuntime();
      context.signal.throwIfAborted();
      return evaluateGithubCopilotDecision(batch, context);
    },
  };
}
