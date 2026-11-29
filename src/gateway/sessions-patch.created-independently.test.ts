import { describe, expect, test } from "vitest";
import type { SessionsPatchParams } from "../../packages/gateway-protocol/src/schema/sessions-patch.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { expectPatchError, expectPatchOk, runPatch } from "./sessions-patch.test-support.js";

const key = "agent:main:dashboard:child";
const parent = "agent:main:dashboard:parent";
const lineage = {
  parentSessionKey: parent,
  spawnedBy: parent,
  spawnedBySessionId: "parent-session",
  completionOwnerSessionKey: parent,
  forkSource: { sessionKey: parent, sessionId: "parent-session" },
  inheritedToolPolicyVersion: 1,
  inheritedToolAllow: ["read"],
  inheritedToolDeny: ["exec"],
  subagentControlScope: "children",
  permissionMode: "read-only",
} satisfies Partial<SessionEntry>;

function child(extra: Partial<SessionEntry> = {}, storeKey = key) {
  const original = { sessionId: "child", updatedAt: 1, ...lineage, ...extra };
  const store = { [storeKey]: original };
  const patch = (changes: Partial<SessionsPatchParams>) =>
    runPatch({
      store,
      storeKey,
      patch: { key: storeKey, expectedSessionId: "child", ...changes },
    });
  return { original, store, patch };
}

describe("top-level placement via independence", () => {
  test("promotes and pins atomically without changing lineage or execution authority", async () => {
    const { patch } = child();
    const promoted = expectPatchOk(await patch({ createdIndependently: true, pinned: true }));
    expect(promoted).toMatchObject({
      ...lineage,
      createdIndependently: true,
      pinnedAt: expect.any(Number),
    });
    const snoozedUntil = Date.now() + 60_000;
    expect(expectPatchOk(await patch({ snoozedUntil }))).toMatchObject({
      ...lineage,
      createdIndependently: true,
      snoozedUntil,
    });
  });

  test("rejects pinning a nested child", async () => {
    const { patch } = child();
    expectPatchError(
      await patch({ pinned: true, expectedSessionId: undefined }),
      "cannot pin a child session",
    );
  });

  test("keeps independence across archive and restore", async () => {
    const { patch } = child({ createdIndependently: true, pinnedAt: 10 });
    for (const archived of [true, false]) {
      expect(expectPatchOk(await patch({ archived }))).toMatchObject({
        ...lineage,
        createdIndependently: true,
      });
    }
  });

  test("ordinary later patches leave the stamp alone", async () => {
    const { patch } = child();
    expectPatchOk(await patch({ createdIndependently: true }));
    expect(expectPatchOk(await patch({ label: "Renamed" }))).toMatchObject({
      createdIndependently: true,
    });
  });

  test.each<[string, Partial<SessionEntry>, Partial<SessionsPatchParams>, string]>([
    ["agent:main:subagent:hidden", {}, {}, "only a persistent session can be marked independent"],
    [key, { sessionId: "" }, {}, "session not found"],
    [key, {}, { expectedSessionId: undefined }, "expectedSessionId required"],
  ])("rejects independence for %s: %j / %j (%s)", async (storeKey, entry, extra, error) => {
    const value = child(entry, storeKey);
    expectPatchError(await value.patch({ createdIndependently: true, ...extra }), error);
    expect(value.store[storeKey]).toBe(value.original);
  });
});
