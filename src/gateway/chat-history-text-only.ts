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

function hasRenderableError(record: Record<string, unknown>): boolean {
  if (record.role !== "assistant") {
    return false;
  }
  if (typeof record.errorMessage === "string" && record.errorMessage.trim().length > 0) {
    return true;
  }
  return record.stopReason === "error";
}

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
  const kept = content.filter((part) => {
    const type = asOptionalRecord(part)?.type;
    return typeof type !== "string" || !HIDDEN_PART_TYPES.has(type);
  });
  if (kept.length === content.length) {
    return message;
  }
  // Rows made only of tool/thinking parts carry nothing a text renderer can show,
  // except persisted assistant error rows whose errorMessage/stopReason renders directly.
  if (kept.length === 0) {
    return hasRenderableError(record) ? { ...record, content: [] } : undefined;
  }
  return { ...record, content: kept };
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
      // SAFETY: the projection only drops content parts from the same message record.
      projected.push(next as T);
    }
  }
  return projected;
}
