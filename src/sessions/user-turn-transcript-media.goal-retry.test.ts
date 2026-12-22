// FORK(pending-input takeover): goal turns reclaim cancelled AND interrupted custody.
import { beforeEach, describe, expect, it, vi } from "vitest";

const stageSessionPendingInput = vi.fn(async (_target: unknown, _options: unknown) => ({
  inputId: "input-1",
  state: "pending",
}));

// mock-isolation: pending-input staging is captured without touching the session database.
vi.mock("../config/sessions/session-accessor.pending-inputs.js", () => ({
  stageSessionPendingInput: (target: unknown, options: unknown) =>
    stageSessionPendingInput(target, options),
}));
// mock-isolation: no queued chat admission state in this scenario.
vi.mock("../gateway/queued-chat-input-admission.js", () => ({
  readQueuedChatInputAdmission: () => undefined,
}));

const { stageUserTurnPendingInput } = await import("./user-turn-transcript-media.js");

type Recorder = Parameters<typeof stageUserTurnPendingInput>[0];
type Target = Parameters<typeof stageUserTurnPendingInput>[1];
type Options = Parameters<typeof stageUserTurnPendingInput>[2];

const recorder = { assertOriginalInputCommit: undefined } as unknown as Recorder;
const target = { config: {} } as unknown as Target;
const storageTarget = { sessionId: "s1" } as unknown as NonNullable<Options["storageTarget"]>;

function stagedOptions() {
  return stageSessionPendingInput.mock.calls.at(-1)?.[1] as Record<string, unknown>;
}

describe("stageUserTurnPendingInput goalRetry", () => {
  beforeEach(() => stageSessionPendingInput.mockClear());

  it("forces both retry flags for goal turns and never forwards goalRetry", async () => {
    await stageUserTurnPendingInput(recorder, target, {
      runId: "run-1",
      storageTarget,
      message: { role: "user", content: "continue", timestamp: 1 },
      goalRetry: true,
    } as Options);
    const options = stagedOptions();
    expect(options.retryCancelled).toBe(true);
    expect(options.retryInterrupted).toBe(true);
    expect(options).not.toHaveProperty("goalRetry");
    expect(options).not.toHaveProperty("storageTarget");
  });

  it("passes caller retry flags through unchanged for non-goal turns", async () => {
    await stageUserTurnPendingInput(recorder, target, {
      runId: "run-2",
      storageTarget,
      message: { role: "user", content: "continue", timestamp: 1 },
      goalRetry: false,
      retryCancelled: true,
    } as Options);
    const options = stagedOptions();
    expect(options.retryCancelled).toBe(true);
    expect(options).not.toHaveProperty("retryInterrupted");
  });
});
