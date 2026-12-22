import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PreparedAgentRunAdmission } from "../../agents/admitted-run-context.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { prepareReplySubagentContinuation } from "./agent-runner-subagent.js";

const mocks = vi.hoisted(() => ({
  reactivateCompletedSubagentSession: vi.fn(),
  adoptRestartRetainedSubagentRun: vi.fn(),
  settleRestartRetainedSubagentRun: vi.fn(),
}));

// mock-isolation: asserts reactivation calls without the live registry.
vi.mock("../../gateway/session-subagent-reactivation.js", () => ({
  reactivateCompletedSubagentSession: mocks.reactivateCompletedSubagentSession,
}));

// mock-isolation: restart adoption is asserted through spies, not registry state.
vi.mock("../../agents/subagents/registry/subagent-registry.js", () => ({
  adoptRestartRetainedSubagentRun: mocks.adoptRestartRetainedSubagentRun,
  settleRestartRetainedSubagentRun: mocks.settleRestartRetainedSubagentRun,
}));

const visibleChildKey = "agent:main:dashboard:11111111-1111-4111-8111-111111111111";
const hiddenChildKey = "agent:main:subagent:child-1";
const parentKey = "agent:main:dashboard:22222222-2222-4222-8222-222222222222";

const visibleEntry: SessionEntry = {
  sessionId: "visible-session",
  updatedAt: 1,
  createdVia: "spawn",
  spawnedBy: parentKey,
  spawnDepth: 1,
};

const hiddenEntry: SessionEntry = {
  sessionId: "hidden-session",
  updatedAt: 1,
  spawnedBy: parentKey,
  spawnDepth: 1,
};

function makeTurn(params: {
  sessionKey: string;
  entry: SessionEntry;
  inputProvenance?: InputProvenance;
  prompt?: string;
}): AgentTurnParams {
  return {
    sessionKey: params.sessionKey,
    getActiveSessionEntry: () => params.entry,
    sessionCtx: {},
    followupRun: {
      prompt: params.prompt ?? "Direct human follow-up",
      run: {
        agentId: "main",
        inputProvenance: params.inputProvenance,
      },
    },
  } as unknown as AgentTurnParams;
}

const admission = {
  assertSourceCurrent: vi.fn(),
} as unknown as PreparedAgentRunAdmission;

describe("prepareReplySubagentContinuation", () => {
  beforeEach(() => {
    mocks.reactivateCompletedSubagentSession.mockReset().mockResolvedValue(true);
    mocks.adoptRestartRetainedSubagentRun.mockReset().mockResolvedValue(undefined);
    mocks.settleRestartRetainedSubagentRun.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ["explicit external_user", { kind: "external_user" as const }],
    ["absent provenance", undefined],
  ])(
    "skips parent subagent reactivation on direct human replies in visible spawned dashboard sessions (%s)",
    async (_label, inputProvenance) => {
      await prepareReplySubagentContinuation(
        makeTurn({ sessionKey: visibleChildKey, entry: visibleEntry, inputProvenance }),
        "run-human-1",
        {},
        admission,
      );
      expect(mocks.reactivateCompletedSubagentSession).not.toHaveBeenCalled();

      // Hidden subagent control keeps reactivation under the same human provenance.
      await prepareReplySubagentContinuation(
        makeTurn({ sessionKey: hiddenChildKey, entry: hiddenEntry, inputProvenance }),
        "run-hidden-1",
        {},
        admission,
      );
      expect(mocks.reactivateCompletedSubagentSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionKey: hiddenChildKey,
          runId: "run-hidden-1",
          task: "Direct human follow-up",
        }),
      );
    },
  );

  it("still continues paused parent tasks on tool_handoff / exec wakes and graceful restarts in visible spawned sessions", async () => {
    // Direct human message does not adopt a paused owner; subsequent handoff/exec wakes still do.
    await prepareReplySubagentContinuation(
      makeTurn({
        sessionKey: visibleChildKey,
        entry: visibleEntry,
        inputProvenance: { kind: "external_user" },
      }),
      "run-human-during-pause",
      {},
      admission,
    );
    expect(mocks.reactivateCompletedSubagentSession).not.toHaveBeenCalled();

    await prepareReplySubagentContinuation(
      makeTurn({
        sessionKey: visibleChildKey,
        entry: visibleEntry,
        inputProvenance: { kind: "internal_system", sourceTool: "exec" },
      }),
      "run-exec-wake",
      {},
      admission,
    );
    expect(mocks.reactivateCompletedSubagentSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionKey: visibleChildKey,
        runId: "run-exec-wake",
        continuesPausedTask: true,
      }),
    );

    await prepareReplySubagentContinuation(
      makeTurn({
        sessionKey: visibleChildKey,
        entry: visibleEntry,
        inputProvenance: { kind: "internal_system", sourceTool: "restart" },
      }),
      "run-restart-resume",
      {},
      admission,
    );
    expect(mocks.adoptRestartRetainedSubagentRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        childSessionKey: visibleChildKey,
        runId: "run-restart-resume",
      }),
    );
  });
});
