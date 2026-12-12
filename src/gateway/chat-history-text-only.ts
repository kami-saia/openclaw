// FORK: chat.history textOnly projection for clients that render only conversation text.
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const HIDDEN_PART_TYPES = new Set([
  "thinking",
  "redacted_thinking",
  "redactedThinking",
  "toolCall",
  "toolUse",
  "tool_use",
  "toolResult",
  "tool_result",
]);

function projectTextOnlyMessage(message: unknown): unknown {
  const record = asOptionalRecord(message);
  if (!record) {
    return message;
  }
  if (record.role === "toolResult" || record.role === "tool") {
    return undefined;
  }
  const content = record.content;
  if (!Array.isArray(content)) {
    return message;
  }
  const kept = content.filter(
    (part) => !HIDDEN_PART_TYPES.has(String(asOptionalRecord(part)?.type ?? "")),
  );
  if (kept.length === content.length) {
    return message;
  }
  // Rows made only of tool/thinking parts carry nothing a text renderer can show.
  return kept.length === 0 ? undefined : { ...record, content: kept };
}

/**
 * Drop tool results and strip thinking/tool parts, keeping ids, timestamps, sender and
 * reply metadata. Paging cursors stay on raw transcript anchors, so a page may shrink.
 */
export function projectChatHistoryTextOnly<T>(messages: readonly T[]): T[] {
  const projected: T[] = [];
  for (const message of messages) {
    const next = projectTextOnlyMessage(message);
    if (next !== undefined) {
      projected.push(next as T);
    }
  }
  return projected;
}
