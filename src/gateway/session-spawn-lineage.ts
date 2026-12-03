import type { SessionEntry } from "../config/sessions/types.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { resolveSessionChildController } from "./session-utils-core.js";

/** Who sends a turn's input: a live spawner, a finished dashboard handoff, or nobody. */
export function resolveActiveSpawnLineage(
  sessionKey: string | undefined,
  entry: SessionEntry | undefined,
): { spawnedBy?: string; isUncontrolledDashboardChild: boolean } {
  const spawnedBy = entry?.spawnedBy;
  if (!entry || !spawnedBy) {
    return { isUncontrolledDashboardChild: false };
  }
  if (!sessionKey) {
    return { spawnedBy, isUncontrolledDashboardChild: false };
  }
  const controlled = Boolean(resolveSessionChildController(sessionKey, entry));
  // An independent session keeps its spawn as lineage; the spawner no longer sends its input.
  if (entry.createdIndependently === true && !controlled) {
    return { isUncontrolledDashboardChild: false };
  }
  return {
    spawnedBy,
    isUncontrolledDashboardChild:
      !controlled && parseAgentSessionKey(sessionKey)?.rest.startsWith("dashboard:") === true,
  };
}
