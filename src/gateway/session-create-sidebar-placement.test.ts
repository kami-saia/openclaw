import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntry, patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { isPinnableSessionEntry } from "../config/sessions/session-pin-policy.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createGatewaySession } from "./session-create-service.js";

const parentKey = "agent:main:dashboard:parent";
const common = {
  cfg: {},
  commandSource: "test",
  operatorRoleActor: { kind: "system" },
} as const;

// FORK: sessions_create peers start top-level; ordinary spawned children stay nested.
it.each([
  { name: "independent peer", independent: true },
  { name: "ordinary child", independent: false },
])("stores the starting sidebar placement of an $name", async ({ independent }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const parent = await createGatewaySession({ ...common, key: parentKey });
    assert(parent.ok);
    const key = "agent:main:dashboard:created";
    const created = await createGatewaySession({
      ...common,
      key,
      parentSessionKey: parentKey,
      spawnToolPolicy: { version: 1 as const, allow: [], deny: [] },
      spawnDepth: 1,
      creation: {
        via: "spawn",
        actor: { type: "agent", id: "main" },
        ...(independent ? { createdIndependently: true as const } : {}),
      },
    });
    assert(created.ok, JSON.stringify(created));
    const stored = loadSessionEntry({ agentId: "main", sessionKey: key });
    expect(stored?.spawnedBy).toBe(parentKey);
    expect(stored?.sidebarRoot).toBe(independent ? true : undefined);
    expect(stored?.createdIndependently).toBe(independent ? true : undefined);
    expect(isPinnableSessionEntry(key, stored)).toBe(independent);
  });
});

it("does not restore root placement when a moved peer is opened again", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const parent = await createGatewaySession({ ...common, key: parentKey });
    assert(parent.ok);
    const key = "agent:main:dashboard:moved";
    const request = {
      ...common,
      key,
      parentSessionKey: parentKey,
      spawnToolPolicy: { version: 1 as const, allow: [], deny: [] },
      spawnDepth: 1,
      creation: {
        via: "spawn" as const,
        actor: { type: "agent" as const, id: "main" },
        createdIndependently: true as const,
      },
    };
    const first = await createGatewaySession(request);
    assert(first.ok, JSON.stringify(first));
    await patchSessionEntryCore({ agentId: "main", sessionKey: key }, () => ({
      sidebarRoot: undefined,
      $sidebarParentKey: parentKey,
    }));
    const { spawnToolPolicy: _policy, spawnDepth: _depth, ...reopen } = request;
    const reopened = await createGatewaySession(reopen);
    assert(reopened.ok, JSON.stringify(reopened));
    const stored = loadSessionEntry({ agentId: "main", sessionKey: key });
    expect(stored).toMatchObject({ createdIndependently: true, $sidebarParentKey: parentKey });
    expect(stored?.sidebarRoot).toBeUndefined();
  });
});
