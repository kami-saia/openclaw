// FORK: identity/operational system-prompt split for Responses routes.
// Kept out of openai-responses-replay-messages-internal.ts (upstream file already over
// the max-lines cap) so the fork adds a single hook line there.
import type { ResponseInput } from "openai/resources/responses/responses.js";
import {
  prepareSystemPrompt,
  splitSystemPromptIdentityBoundary,
} from "../utils/system-prompt-cache-boundary.js";
import { RESPONSES_SYSTEM_PROMPT } from "./openai-responses-contracts.js";

/**
 * When the route exposes a role hierarchy, send the constitutive identity half at
 * `system` and operational guidance at `developer`, so the model reads precedence
 * structurally instead of inferring it from prose. Returns undefined when the route
 * has no hierarchy or the prompt has no identity boundary; callers then fall through
 * to upstream's single (cached) instruction message.
 */
export function identitySplitInput(
  systemPrompt: string | undefined,
  options: { includeSystemPrompt?: boolean } | undefined,
  instructionRole: "developer" | "system",
): ResponseInput | undefined {
  if (options?.includeSystemPrompt === false || !systemPrompt || instructionRole !== "developer") {
    return undefined;
  }
  const split = splitSystemPromptIdentityBoundary(systemPrompt);
  if (!split) {
    return undefined;
  }
  return (["system", "developer"] as const).map((role) => ({
    type: "message" as const,
    role,
    content: [
      {
        type: "input_text" as const,
        text: prepareSystemPrompt(role === "system" ? split.identity : split.operational)
          .instructions,
      },
    ],
    [RESPONSES_SYSTEM_PROMPT]: true,
  }));
}
