import { beforeEach, expect, it, vi } from "vitest";

const controller = vi.hoisted(() => ({ key: undefined as string | undefined }));
// mock-isolation: controller lookup is driven per test without a real session store.
vi.mock("./session-utils-core.js", () => ({
  resolveSessionChildController: () => controller.key,
}));

const { resolveActiveSpawnLineage } = await import("./session-spawn-lineage.js");

const spawned = {
  sessionId: "s",
  updatedAt: 1,
  spawnedBy: "agent:main:parent",
  parentSessionKey: "agent:main:parent",
  spawnDepth: 1,
};

beforeEach(() => {
  controller.key = undefined;
});

it("treats an unspawned session as fresh input", () => {
  expect(
    resolveActiveSpawnLineage("agent:main:dashboard:a", { sessionId: "s", updatedAt: 1 }),
  ).toEqual({ isUncontrolledDashboardChild: false });
});

it("keeps a finished dashboard spawn as a handoff", () => {
  expect(resolveActiveSpawnLineage("agent:main:dashboard:a", spawned)).toEqual({
    spawnedBy: "agent:main:parent",
    isUncontrolledDashboardChild: true,
  });
});

it("drops the spawner of an independent session with no live controller", () => {
  expect(
    resolveActiveSpawnLineage("agent:main:dashboard:a", { ...spawned, createdIndependently: true }),
  ).toEqual({ isUncontrolledDashboardChild: false });
});

it("keeps a live controller's spawn even on an independent session", () => {
  controller.key = "agent:main:parent";
  expect(
    resolveActiveSpawnLineage("agent:main:dashboard:a", { ...spawned, createdIndependently: true }),
  ).toEqual({ spawnedBy: "agent:main:parent", isUncontrolledDashboardChild: false });
});

it("keeps a non-dashboard spawn as spawned input", () => {
  expect(resolveActiveSpawnLineage("agent:main:worker", spawned)).toEqual({
    spawnedBy: "agent:main:parent",
    isUncontrolledDashboardChild: false,
  });
});

it("keeps the spawner when there is no session key to check", () => {
  expect(resolveActiveSpawnLineage(undefined, { ...spawned, createdIndependently: true })).toEqual({
    spawnedBy: "agent:main:parent",
    isUncontrolledDashboardChild: false,
  });
});
