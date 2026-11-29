import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import type { SessionAccessScope } from "./session-accessor.sqlite-contract.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { readSessionIdentitySnapshot } from "./session-accessor.sqlite-entry-store.js";
import { prepareSessionIdentityPublication } from "./session-accessor.sqlite-identity.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { collectSessionEntryLookupKeys } from "./store-entry.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

/** Replaces an entry through the one-way independence migration that sessions.patch owns. */
export function replaceIndependentSessionEntrySyncForTest(
  scope: SessionAccessScope,
  entry: SessionEntry,
): void {
  const resolved = resolveSqliteScope(scope);
  const publish = runOpenClawAgentWriteTransaction(
    (database) => {
      const previous = readSessionIdentitySnapshot(
        database,
        collectSessionEntryLookupKeys(resolved.sessionKey),
      );
      const written = writeSessionEntry(
        database,
        resolved.sessionKey,
        { ...entry, createdIndependently: true },
        { archiveUndo: { kind: "invalidate" }, independenceMutation: true },
      );
      const current = new Map(previous);
      current.set(resolved.sessionKey, written);
      return prepareSessionIdentityPublication(database, resolved.agentId, previous, current);
    },
    toDatabaseOptions(resolved),
    { operationLabel: "session-entry.replace" },
  );
  publish();
}
