import {
  isCronSessionKey,
  isDashboardSessionKey,
  isSubagentSessionKey,
} from "../../../sessions/session-key-utils.js";
import { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import { resolveModelCallUrgency } from "../../run-trigger.js";
import type { PrepareEmbeddedAttemptStreamInput } from "./attempt-stream-prepare.types.js";
import type { EmbeddedRunCompletionCheck } from "./terminal-retry-state.js";

type CompletionAction =
  | { failure: string }
  | { message: { customType: string; display: false; content: string } };

function isDirectInteractiveUserInput(
  attempt: Parameters<typeof resolveModelCallUrgency>[0],
): boolean {
  if (
    attempt.inputProvenance?.kind === "inter_session" ||
    attempt.inputProvenance?.kind === "internal_system"
  ) {
    return false;
  }
  return (
    attempt.currentInboundEventKind === "user_request" ||
    attempt.inputProvenance?.kind === "external_user" ||
    attempt.trigger === "user"
  );
}

function isInteractiveRequesterSession(attempt: {
  sessionKey?: string;
  spawnedBy?: string | null;
}): boolean {
  if (isSubagentSessionKey(attempt.sessionKey) || isCronSessionKey(attempt.sessionKey)) {
    return false;
  }
  if (isDashboardSessionKey(attempt.sessionKey)) {
    return true;
  }
  return !attempt.spawnedBy;
}

export function resolveUncheckedFileChanges(
  attempt: Parameters<typeof resolveModelCallUrgency>[0] & {
    oneShotCliRun?: boolean;
    sessionKey?: string;
    completionCheck?: EmbeddedRunCompletionCheck;
  },
) {
  const tracker = attempt.completionCheck?.uncheckedFileChanges;
  if (!tracker) {
    return undefined;
  }
  if (attempt.oneShotCliRun) {
    return tracker;
  }
  const urgency = resolveModelCallUrgency(attempt);
  if (urgency === "foreground") {
    return undefined;
  }
  if (urgency === "background") {
    return tracker;
  }
  // FORK: visible dashboard sessions with direct user input and trusted subagent
  // completion/settle handoffs returning to an interactive requester are live chat,
  // not unattended runs (avoids duplicate final replies in chat history).
  if (isDashboardSessionKey(attempt.sessionKey) && isDirectInteractiveUserInput(attempt)) {
    return undefined;
  }
  if (attempt.trustedInternalHandoff && isInteractiveRequesterSession(attempt)) {
    return undefined;
  }
  return tracker;
}

export function prepareAttemptCompletionCheck(
  attempt: PrepareEmbeddedAttemptStreamInput["attempt"],
  canRevise: boolean,
) {
  const state = canRevise && !attempt.silentExpected ? attempt.completionCheck : undefined;
  if (!state) {
    return undefined;
  }
  const scribeCheck = resolveReplyExpectation(attempt) !== "optional";
  if (
    scribeCheck &&
    !state.conversationScribe &&
    attempt.sessionKey &&
    attempt.prompt?.includes("knowledge_plan_conversations") &&
    attempt.toolBindings?.knowledge_scribe === "conversations"
  ) {
    state.conversationScribe = ConversationScribeWork.fromPrompt(
      attempt.sessionKey,
      attempt.prompt,
      attempt.config?.agents?.defaults?.userTimezone,
    );
  }
  const scribe = scribeCheck ? state.conversationScribe : undefined;
  const memory = scribeCheck ? state.memoryScribe : undefined;
  const fileChanges = resolveUncheckedFileChanges(attempt);
  if (!scribe && !memory?.sources && !fileChanges) {
    return undefined;
  }
  const onAgentToolResult: typeof attempt.onAgentToolResult = (event) => {
    scribe?.observe(event.toolName, event.result, event.isError);
    attempt.onAgentToolResult?.(event);
  };

  return {
    deferTerminalDelivery: Boolean(scribe || memory?.sources),
    onAgentToolResult,
    next(finalText: string): CompletionAction | undefined {
      const finalStatus = finalText.trim().split("\n").at(-1)?.replace(/[*`>]/g, "").trim();
      const remaining = memory
        ? memory.continueIncomplete(finalText)
        : /^Scribe status:\s*failed\b/i.test(finalStatus ?? "")
          ? undefined
          : scribe?.check(/^Scribe status:\s*needs[ -]attention\b/i.test(finalStatus ?? ""));
      if (!remaining) {
        const notice = fileChanges?.takeNotice();
        return notice
          ? {
              message: {
                customType: "openclaw.unchecked-file-changes",
                display: false,
                content: notice,
              },
            }
          : undefined;
      }
      if (scribe?.failure) {
        return { failure: scribe.failure };
      }
      return {
        message: {
          customType: "openclaw.scribe-remainder-check",
          display: false,
          content: remaining,
        },
      };
    },
  };
}
