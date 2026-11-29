// FORK: upstream withholds the root MEMORY.md from every channel/group chat
// (#119198). Some channels are private operator rooms that only arrive as
// "channel" chats; the operator lists their exact session keys in config.
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import type { ChatType } from "../channels/chat-type.js";

export type BootstrapSessionContext = {
  sessionKey?: string;
  chatType?: ChatType;
  workspaceDir?: string;
  /** Session keys trusted as private (agents.defaults.privateMemorySessions). */
  privateMemorySessions?: readonly string[];
};

/** True when the session key is explicitly listed as a private memory session. */
export function isTrustedPrivateMemorySession(
  sessionKey: string | undefined,
  privateMemorySessions: readonly string[] | undefined,
): boolean {
  const key = normalizeOptionalLowercaseString(sessionKey);
  if (!key || !privateMemorySessions?.length) {
    return false;
  }
  return privateMemorySessions.some((entry) => normalizeOptionalLowercaseString(entry) === key);
}

/** Group/channel chats are shared unless their session key is listed as private. */
export function isSharedMemoryChat(
  chatType: string | undefined,
  sessionKey: string | undefined,
  privateMemorySessions: readonly string[] | undefined,
): boolean {
  return (
    (chatType === "group" || chatType === "channel") &&
    !isTrustedPrivateMemorySession(sessionKey, privateMemorySessions)
  );
}
