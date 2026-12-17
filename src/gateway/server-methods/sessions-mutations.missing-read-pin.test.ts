import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { sessionDeleteHandlers } from "./sessions-delete.js";
import { sessionMutationHandlers } from "./sessions-mutations.js";
import {
  createSessionMutationTestClient as client,
  createSessionMutationTestContext as context,
} from "./sessions-mutations.owner.test-support.js";
import { setupSessionMutationState } from "./sessions-mutations.state.test-support.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

const withState = setupSessionMutationState();

async function invoke(
  handlers: typeof sessionMutationHandlers,
  method: string,
  params: Record<string, unknown>,
  options: Partial<GatewayRequestHandlerOptions> = {},
) {
  const respond = options.respond ?? vi.fn();
  await handlers[method]!({
    req: { type: "req", id: method, method, params },
    client: options.client ?? client(),
    context: options.context ?? context({}),
    isWebchatConnect: () => true,
    params,
    ...options,
    respond,
  });
  return respond;
}

function countWindows(env: NodeJS.ProcessEnv, sessionKey: string): number {
  const dbPath = openOpenClawAgentDatabase({ agentId: "main", env }).path;
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = reader
      .prepare("SELECT COUNT(*) AS cnt FROM session_windows WHERE session_key = ?")
      .get(sessionKey) as { cnt: number };
    return row.cnt;
  } finally {
    reader.close();
  }
}

describe("sessions.patch missing unread and pin resurrection guard", () => {
  it("does not resurrect a deleted subagent when sessions.patch sends unread=false without expectations", async () => {
    await withState(async (state) => {
      const childKey = "agent:main:subagent:00000000-0000-4000-8000-0000000000aa";
      const seeded = await upsertSessionEntryCore(
        { agentId: "main", env: state.env, sessionKey: childKey },
        { sessionId: "child-session-1", updatedAt: 100, spawnedBy: "agent:main:main" },
      );
      expect(seeded?.sessionId).toBe("child-session-1");

      const broadcast = vi.fn();
      const ctx = { ...context({}), broadcast };
      const delRespond = await invoke(
        sessionDeleteHandlers,
        "sessions.delete",
        { key: childKey, deleteTranscript: true },
        { context: ctx },
      );
      expect(delRespond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ deleted: true }),
        undefined,
      );
      expect(countWindows(state.env, childKey)).toBe(0);

      broadcast.mockClear();

      const patchRespond = await invoke(
        sessionMutationHandlers,
        "sessions.patch",
        { key: childKey, unread: false },
        { context: ctx },
      );
      expect(patchRespond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: expect.stringContaining(`session not found: ${childKey}`),
        }),
      );
      expect(
        loadSessionEntry({ agentId: "main", env: state.env, sessionKey: childKey }),
      ).toBeUndefined();
      expect(countWindows(state.env, childKey)).toBe(0);
      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  it("rejects unread and legacy/personal pin patches on missing ordinary sessions while keeping existing sessions working", async () => {
    await withState(async (state) => {
      const existingKey = "agent:main:main";
      const missingKey = "agent:main:missing-chat";
      await upsertSessionEntryCore(
        { agentId: "main", env: state.env, sessionKey: existingKey },
        { sessionId: "main-session-1", updatedAt: 100, markedUnreadAt: 120 },
      );

      const base = client();
      const legacyClient: GatewayClient = {
        ...base,
        connect: {
          ...base.connect,
          client: { ...base.connect.client, id: "cli", mode: "cli" },
        },
      };

      const missingSubagentKey = "agent:main:subagent:00000000-0000-4000-8000-0000000000cc";
      for (const [targetKey, patch] of [
        [missingKey, { unread: false }],
        [missingKey, { unread: true }],
        [missingKey, { pinned: false }],
        [missingSubagentKey, { pinned: true }],
        [missingSubagentKey, { pinned: false }],
      ] as const) {
        const res = await invoke(
          sessionMutationHandlers,
          "sessions.patch",
          { key: targetKey, ...patch },
          { client: legacyClient },
        );
        expect(res).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ code: "INVALID_REQUEST" }),
        );
        expect(countWindows(state.env, targetKey)).toBe(0);
      }

      const personalPinRes = await invoke(
        sessionMutationHandlers,
        "sessions.patch",
        { key: missingKey, pinned: true },
        {
          client: {
            ...client("profile-pin-test"),
            connect: {
              ...client("profile-pin-test").connect,
              caps: [GATEWAY_CLIENT_CAPS.PERSONAL_SESSION_PINS],
            },
          },
        },
      );
      expect(personalPinRes).toHaveBeenCalledWith(false, undefined, expect.anything());
      expect(countWindows(state.env, missingKey)).toBe(0);

      const readRes = await invoke(sessionMutationHandlers, "sessions.patch", {
        key: existingKey,
        unread: false,
      });
      expect(readRes).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ key: existingKey }),
        undefined,
      );

      const pinRes = await invoke(
        sessionMutationHandlers,
        "sessions.patch",
        { key: existingKey, pinned: true },
        { client: legacyClient },
      );
      expect(pinRes).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ key: existingKey }),
        undefined,
      );
    });
  });

  it("handles mixed sessions.patchMany batches and preserves conditional expectedMarkedUnreadAt semantics", async () => {
    await withState(async (state) => {
      const existingKey = "agent:main:main";
      const deletedChildKey = "agent:main:subagent:00000000-0000-4000-8000-0000000000bb";
      await upsertSessionEntryCore(
        { agentId: "main", env: state.env, sessionKey: existingKey },
        { sessionId: "main-session-2", updatedAt: 100, markedUnreadAt: 150 },
      );

      const batchRes = await invoke(sessionMutationHandlers, "sessions.patchMany", {
        targets: [{ key: existingKey }, { key: deletedChildKey }],
        patch: { unread: false },
      });
      expect(batchRes).toHaveBeenCalledWith(
        true,
        expect.objectContaining({
          outcomes: [
            expect.objectContaining({ key: existingKey, ok: true }),
            expect.objectContaining({
              key: deletedChildKey,
              ok: false,
              error: expect.objectContaining({
                message: expect.stringContaining(`session not found: ${deletedChildKey}`),
              }),
            }),
          ],
        }),
        undefined,
      );
      expect(countWindows(state.env, deletedChildKey)).toBe(0);

      const missingCond = await invoke(sessionMutationHandlers, "sessions.patch", {
        key: deletedChildKey,
        unread: false,
        expectedMarkedUnreadAt: 150,
      });
      expect(missingCond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({ code: "INVALID_REQUEST" }),
      );
      expect(countWindows(state.env, deletedChildKey)).toBe(0);

      const staleCond = await invoke(sessionMutationHandlers, "sessions.patch", {
        key: existingKey,
        unread: false,
        expectedMarkedUnreadAt: 999,
      });
      expect(staleCond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ key: existingKey }),
        undefined,
      );
    });
  });
});
