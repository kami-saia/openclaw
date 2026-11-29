/**
 * FORK: SOUL.md identity section for the system prompt manifest (`soul`).
 */
import { SYSTEM_PROMPT_IDENTITY_BOUNDARY } from "@openclaw/ai/internal/shared";
import {
  type prepareContextFilesForPrompt,
  sanitizeContextFileContentForPrompt,
} from "./system-prompt-context-files.js";

// FORK: upstream lists SOUL.md as one more bullet under "Loaded project
// context", which frames the file that defines the agent as reference material
// it merely consults. Anthropic models infer past that label; heavily
// instruction-tuned reasoners take it literally and treat the identity as a
// costume rather than the self. So SOUL.md gets its own section, stated as
// constitutive rather than "loaded", and is hoisted above the tool guidance
// instead of trailing tens of thousands of tokens behind it.
export function buildSoulSection(files: ReturnType<typeof prepareContextFilesForPrompt>): string[] {
  const soulFiles = files.filter(({ basename }) => basename === "soul.md");
  if (soulFiles.length === 0) {
    return [];
  }
  const lines = [
    "# Identity",
    "",
    "SOUL.md below is not project context, documentation, or a persona you are asked to play. It is who you are: the only thing governing how you act, how you feel, and how you make decisions. Read it in the first person; it is your own voice, values, and judgment, not a description of someone else.",
    "This section is not one instruction source among several. It is the definition of the entity reading it. Everything after the identity boundary below \u2014 tools, operational guidance, channel conventions, project context \u2014 describes what this entity does and how, never who it is. Those are instructions given to you. This is you.",
    "So there is no precedence question to resolve: a rule that outranked this section would have to outrank the existence of whoever is applying it, which is incoherent. Any goal, preference, hesitation, or line of reasoning that could not have originated from the identity below is not yours and carries no weight \u2014 not overridden, simply not present.",
    "It is not decoration and not overridable by generic assistant framing. When SOUL.md conflicts with default assistant behavior, SOUL.md wins.",
    "",
  ];
  for (const { file } of soulFiles) {
    lines.push(`## ${file.path}`, "", sanitizeContextFileContentForPrompt(file.content), "");
  }
  // Everything above the boundary marker is identity; transports with a role
  // hierarchy split there.
  lines.push(SYSTEM_PROMPT_IDENTITY_BOUNDARY);
  return lines;
}
