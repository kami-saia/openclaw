import { afterEach, expect, it, vi } from "vitest";
import { buildSourceReplyPayloadState } from "../agents/embedded-agent-runner/run/source-reply-payloads.js";
import { createTruncatedReplyNotice } from "../agents/embedded-agent-runner/run/terminal-notices.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { markReplyOperationUserReplyAccepted } from "../sessions/reply-operation-accepted-reply.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { recordOperationBackendRunId } from "../sessions/session-controller.state.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import {
  captureNotificationRunFacts,
  shouldSuppressRunNotification,
} from "./notification-run-facts.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import { createChatRunState } from "./server-chat.js";
import { broadcastChatFinal } from "./server-methods/chat-broadcast.js";
import { finalizeChatSendDispatchedReplies } from "./server-methods/chat-send-reply-finalization.js";
import { createChatSendLateReplyFinalizer } from "./server-methods/chat-send-source-finalization.js";
import * as chatTranscriptInject from "./server-methods/chat-transcript-inject.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

// mock-isolation: the terminal path reads runtime config, which is not under test.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => ({}) }));
// mock-isolation: the terminal path reads session rows from the store worker, not under test.
vi.mock("./session-utils-store-worker.js", () => ({
  loadGatewaySessionRow: () => null,
  loadGatewaySessionEntryReadOnlyInWorker: async () => ({ storePath: "", entry: undefined }),
}));

afterEach(() => {
  clearAgentRunContext("run-managed-media");
  clearAgentRunContext("run-inter-session");
  clearAgentRunContext("run-inter-session-empty");
  clearAgentRunContext("run-inter-session-steered");
  clearAgentRunContext("run-runtime-inter");
  clearAgentRunContext("run-finalizer-progress");
  clearAgentRunContext("run-finalizer-notice");
  clearAgentRunContext("run-finalizer-explicit");
  clearAgentRunContext("run-status-notice-ordinary");
  clearAgentRunContext("run-status-notice-error");
  clearAgentRunContext("run-status-notice-mixed");
  clearAgentRunContext("run-status-notice-canvas");
  clearAgentRunContext("run-dispatched-status");
  clearAgentRunContext("run-dispatched-canvas-race");
  clearAgentRunContext("run-dispatched-error-status");
});

it("marks a media-only reply as replied on its notification facts", async () => {
  registerAgentRunContext("run-managed-media", { sessionKey: "session-managed-media" });
  const h = createAgentEventTestHarness();
  h.registerNamed("managed-media");
  await h.emit(
    "run-managed-media",
    "assistant",
    {
      text: "MEDIA:./attachment-catalog-tiny/demo.jpg",
      managedMediaUrls: ["./attachment-catalog-tiny/demo.jpg"],
    },
    { seq: 1 },
  );
  await h.end("run-managed-media", 2);
  const [, payload, opts] = h.chat().at(-1)!;
  expect(payload).toMatchObject({ state: "final", message: undefined });
  expect(opts?.notificationRun).toEqual({ automation: false, replied: true });
});

it("stamps suppressNotification on chat final and suppresses agent-finished intent for sessions_send runs", async () => {
  registerAgentRunContext("run-inter-session", {
    sessionKey: "agent:main:dashboard:target-1",
    suppressNotification: true,
  });
  const h = createAgentEventTestHarness();
  h.registerNamed("inter-session");
  await h.emit("run-inter-session", "assistant", { text: "Peer reply" }, { seq: 1 });
  await h.end("run-inter-session", 2);
  const [, payload, opts] = h.chat().at(-1)!;
  expect(payload).toMatchObject({
    state: "final",
    suppressNotification: true,
  });
  expect(opts?.notificationRun?.suppressNotification).toBe(true);
  expect(
    resolveEventNotificationIntent("chat", payload, { notificationRun: opts?.notificationRun }),
  ).toBeNull();
});

it("stamps suppressNotification on empty trailing chat final for sessions_send runs", async () => {
  registerAgentRunContext("run-inter-session-empty", {
    sessionKey: "agent:main:dashboard:target-2",
    suppressNotification: true,
  });
  const h = createAgentEventTestHarness();
  h.registerNamed("inter-session-empty");
  await h.end("run-inter-session-empty", 1);
  const [, payload] = h.chat().at(-1)!;
  expect(payload).toMatchObject({
    state: "final",
    suppressNotification: true,
    message: undefined,
  });
});

it("does not suppress notification when an accepted human steer overrides a sessions_send run", async () => {
  const sessionKey = "agent:main:dashboard:target-steered";
  const runId = "run-inter-session-steered";
  const operation = createReplyOperation({
    sessionId: "sess-steered",
    sessionKey,
    resetTriggered: false,
  });
  recordOperationBackendRunId(operation, runId);
  try {
    registerAgentRunContext(runId, { sessionKey, suppressNotification: true });
    markReplyOperationUserReplyAccepted(operation, "result-required");
    expect(shouldSuppressRunNotification(runId)).toBe(false);
    const facts = captureNotificationRunFacts(runId);
    expect(facts?.suppressNotification).toBeUndefined();
  } finally {
    operation.complete();
  }
});

it("honors captured runtime notificationRun facts on broadcastChatFinal and exempts explicit message(send) finals", () => {
  const sessionKey = "agent:main:dashboard:target-3";
  registerAgentRunContext("run-runtime-inter", {
    sessionKey,
    suppressNotification: true,
  });
  const runtimeFacts = captureNotificationRunFacts("run-runtime-inter");
  expect(runtimeFacts?.suppressNotification).toBe(true);
  const broadcast = vi.fn();
  const ctx = {
    broadcast,
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map<string, number>(),
  };
  // 1. Ordinary final using differing clientRunId inherits runtimeFacts.suppressNotification
  broadcastChatFinal({
    terminalEntry: undefined,
    context: ctx,
    runId: "client-run-1",
    sessionKey,
    notificationRun: runtimeFacts,
    message: { role: "assistant", content: [{ type: "text", text: "Inter-session reply" }] },
  });
  const [, suppressedPayload, suppressedOpts] = broadcast.mock.calls.at(-1)!;
  expect(suppressedPayload).toMatchObject({ state: "final", suppressNotification: true });
  expect(
    resolveEventNotificationIntent("chat", suppressedPayload, {
      notificationRun: suppressedOpts?.notificationRun,
    }),
  ).toBeNull();

  // 2. Explicit message(action=send) final overrides suppressNotification: false and notifies normally
  broadcastChatFinal({
    terminalEntry: undefined,
    context: ctx,
    runId: "client-run-2",
    sessionKey,
    notificationRun: runtimeFacts,
    suppressNotification: false,
    message: { role: "assistant", content: [{ type: "text", text: "Explicit alert to user" }] },
  });
  const [, explicitPayload, explicitOpts] = broadcast.mock.calls.at(-1)!;
  expect(explicitPayload).not.toHaveProperty("suppressNotification");
  expect(
    resolveEventNotificationIntent("chat", explicitPayload, {
      notificationRun: explicitOpts?.notificationRun,
    }),
  ).toMatchObject({ category: "agent-finished" });
});

function createFinalizerTestContext() {
  const broadcast = vi.fn();
  const chatRunState = createChatRunState();
  const context = {
    broadcast,
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map<string, number>(),
    chatRunState,
    removeChatRun: vi.fn(),
    getRuntimeConfig: () => ({}),
    logGateway: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as GatewayRequestContext;
  return { broadcast, context };
}

it("keeps suppressNotification on ordinary final after an explicit message(send) progress payload on the same suppressed run", async () => {
  const sessionKey = "agent:main:dashboard:target-finalizer-1";
  const runtimeRunId = "run-finalizer-progress";
  const clientRunId = "client-finalizer-progress";
  registerAgentRunContext(runtimeRunId, { sessionKey, suppressNotification: true });
  const { broadcast, context } = createFinalizerTestContext();
  const progress = buildSourceReplyPayloadState({
    payloads: [{ text: "Progress update", sourceReplyFinal: false }],
    runId: runtimeRunId,
    sessionKey,
  });
  const finalize = createChatSendLateReplyFinalizer({
    context,
    accountId: undefined,
    terminalEntry: undefined,
    session: {
      cfg: {},
      agentId: "main",
      sessionKey,
      backingSessionId: "sess-finalizer-1",
      clientRunId,
      sessionLoadOptions: { agentId: "main" },
    },
  });
  await finalize({
    runId: runtimeRunId,
    clientRunId,
    payloads: [...progress.replyItems, { text: "Ordinary trailing assistant final" }],
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, payload, opts] = broadcast.mock.calls.at(-1)!;
  expect(payload).toMatchObject({ state: "final", suppressNotification: true });
  expect(
    resolveEventNotificationIntent("chat", payload, { notificationRun: opts?.notificationRun }),
  ).toBeNull();
});

it("keeps suppressNotification on mirrored host notices like truncated-reply on a suppressed run", async () => {
  const sessionKey = "agent:main:dashboard:target-finalizer-2";
  const runtimeRunId = "run-finalizer-notice";
  const clientRunId = "client-finalizer-notice";
  registerAgentRunContext(runtimeRunId, { sessionKey, suppressNotification: true });
  const { broadcast, context } = createFinalizerTestContext();
  const truncatedNotice = createTruncatedReplyNotice({
    runId: runtimeRunId,
    sessionKey,
    messageChannel: "webchat",
  });
  const finalize = createChatSendLateReplyFinalizer({
    context,
    accountId: undefined,
    terminalEntry: undefined,
    session: {
      cfg: {},
      agentId: "main",
      sessionKey,
      backingSessionId: "sess-finalizer-2",
      clientRunId,
      sessionLoadOptions: { agentId: "main" },
    },
  });
  await finalize({
    runId: runtimeRunId,
    clientRunId,
    payloads: [truncatedNotice],
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, payload, opts] = broadcast.mock.calls.at(-1)!;
  expect(payload).toMatchObject({ state: "final", suppressNotification: true });
  expect(
    resolveEventNotificationIntent("chat", payload, { notificationRun: opts?.notificationRun }),
  ).toBeNull();
});

it("exempts explicit message(send) final payloads published through the late finalizer on a suppressed run", async () => {
  const sessionKey = "agent:main:dashboard:target-finalizer-3";
  const runtimeRunId = "run-finalizer-explicit";
  const clientRunId = "client-finalizer-explicit";
  registerAgentRunContext(runtimeRunId, { sessionKey, suppressNotification: true });
  const { broadcast, context } = createFinalizerTestContext();
  const explicitFinal = buildSourceReplyPayloadState({
    payloads: [{ text: "Explicit heads up", sourceReplyFinal: true }],
    runId: runtimeRunId,
    sessionKey,
  });
  const finalize = createChatSendLateReplyFinalizer({
    context,
    accountId: undefined,
    terminalEntry: undefined,
    session: {
      cfg: {},
      agentId: "main",
      sessionKey,
      backingSessionId: "sess-finalizer-3",
      clientRunId,
      sessionLoadOptions: { agentId: "main" },
    },
  });
  await finalize({
    runId: runtimeRunId,
    clientRunId,
    payloads: explicitFinal.replyItems,
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, payload, opts] = broadcast.mock.calls.at(-1)!;
  expect(payload).toMatchObject({ state: "final" });
  expect(payload.suppressNotification).toBeUndefined();
  expect(
    resolveEventNotificationIntent("chat", payload, { notificationRun: opts?.notificationRun }),
  ).toMatchObject({ category: "agent-finished" });
});

it.each([
  {
    label: "compaction",
    flag: { isCompactionNotice: true as const },
    text: "🧹 Compaction complete",
  },
  { label: "fallback", flag: { isFallbackNotice: true as const }, text: "Model switched" },
  { label: "status", flag: { isStatusNotice: true as const }, text: "⚙️ Compacted: done" },
])(
  "silences non-error $label status-notice-only finals on ordinary runs while keeping errors audible",
  async ({ flag, text }) => {
    const sessionKey = "agent:main:dashboard:target-status-table";
    const ordinaryRunId = "run-status-notice-ordinary";
    registerAgentRunContext(ordinaryRunId, { sessionKey });
    const { broadcast, context } = createFinalizerTestContext();
    const finalize = createChatSendLateReplyFinalizer({
      context,
      accountId: undefined,
      terminalEntry: undefined,
      session: {
        cfg: {},
        agentId: "main",
        sessionKey,
        backingSessionId: "sess-status-table",
        clientRunId: ordinaryRunId,
        sessionLoadOptions: { agentId: "main" },
      },
    });
    await finalize({
      runId: ordinaryRunId,
      clientRunId: ordinaryRunId,
      payloads: [{ text, ...flag }],
      completion: { kind: "completed" },
      isCurrent: () => true,
    });
    const [, quietPayload, quietOpts] = broadcast.mock.calls.at(-1)!;
    expect(quietPayload).toMatchObject({ state: "final", suppressNotification: true });
    expect(
      resolveEventNotificationIntent("chat", quietPayload, {
        notificationRun: quietOpts?.notificationRun,
      }),
    ).toBeNull();

    // Same flag combined with isError: true must still notify normally
    const errRunId = "run-status-notice-error";
    registerAgentRunContext(errRunId, { sessionKey });
    const errHarness = createFinalizerTestContext();
    const finalizeErr = createChatSendLateReplyFinalizer({
      context: errHarness.context,
      accountId: undefined,
      terminalEntry: undefined,
      session: {
        cfg: {},
        agentId: "main",
        sessionKey,
        backingSessionId: "sess-status-table",
        clientRunId: errRunId,
        sessionLoadOptions: { agentId: "main" },
      },
    });
    await finalizeErr({
      runId: errRunId,
      clientRunId: errRunId,
      payloads: [{ text, ...flag, isError: true }],
      completion: { kind: "completed" },
      isCurrent: () => true,
    });
    const [, errPayload, errOpts] = errHarness.broadcast.mock.calls.at(-1)!;
    expect(errPayload).toMatchObject({ state: "final" });
    expect(errPayload.suppressNotification).toBeUndefined();
    expect(
      resolveEventNotificationIntent("chat", errPayload, {
        notificationRun: errOpts?.notificationRun,
      }),
    ).toMatchObject({ category: "agent-finished" });
  },
);

it("does not silence mixed notice+reply finals, canvas finals, or subsequent real replies on the same run", async () => {
  const sessionKey = "agent:main:dashboard:target-status-mixed";
  const runId = "run-status-notice-mixed";
  registerAgentRunContext(runId, { sessionKey });
  const { broadcast, context } = createFinalizerTestContext();
  const finalize = createChatSendLateReplyFinalizer({
    context,
    accountId: undefined,
    terminalEntry: undefined,
    session: {
      cfg: {},
      agentId: "main",
      sessionKey,
      backingSessionId: "sess-status-mixed",
      clientRunId: runId,
      sessionLoadOptions: { agentId: "main" },
    },
  });
  // 1. Mixed compaction notice + real assistant reply -> audible
  await finalize({
    runId,
    clientRunId: runId,
    payloads: [
      { text: "🧹 Compaction complete", isCompactionNotice: true },
      { text: "Here is your answer." },
    ],
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, mixedPayload, mixedOpts] = broadcast.mock.calls.at(-1)!;
  expect(mixedPayload.suppressNotification).toBeUndefined();
  expect(
    resolveEventNotificationIntent("chat", mixedPayload, {
      notificationRun: mixedOpts?.notificationRun,
    }),
  ).toMatchObject({ category: "agent-finished" });

  // 2. Status notice followed by real reply on the same run -> notice quiet, real reply audible
  await finalize({
    runId,
    clientRunId: runId,
    payloads: [{ text: "Model switched", isFallbackNotice: true }],
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, noticePayload] = broadcast.mock.calls.at(-1)!;
  expect(noticePayload.suppressNotification).toBe(true);
  await finalize({
    runId,
    clientRunId: runId,
    payloads: [{ text: "Follow-up real answer" }],
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, realPayload, realOpts] = broadcast.mock.calls.at(-1)!;
  expect(realPayload.suppressNotification).toBeUndefined();
  expect(
    resolveEventNotificationIntent("chat", realPayload, {
      notificationRun: realOpts?.notificationRun,
    }),
  ).toMatchObject({ category: "agent-finished" });

  // 3. Status notice with canvas blocks attached -> audible
  const canvasRunId = "run-status-notice-canvas";
  registerAgentRunContext(canvasRunId, { sessionKey });
  const canvasHarness = createFinalizerTestContext();
  const canvasRun = canvasHarness.context.chatRunState.getOrCreate(canvasRunId);
  canvasRun.canvasBlocks = [{ type: "canvas", ref: "cv_1", title: "Card" } as never];
  const finalizeCanvas = createChatSendLateReplyFinalizer({
    context: canvasHarness.context,
    accountId: undefined,
    terminalEntry: undefined,
    session: {
      cfg: {},
      agentId: "main",
      sessionKey,
      backingSessionId: "sess-status-mixed",
      clientRunId: canvasRunId,
      sessionLoadOptions: { agentId: "main" },
    },
  });
  await finalizeCanvas({
    runId: canvasRunId,
    clientRunId: canvasRunId,
    payloads: [{ text: "⚙️ Done", isStatusNotice: true }],
    completion: { kind: "completed" },
    isCurrent: () => true,
  });
  const [, canvasPayload, canvasOpts] = canvasHarness.broadcast.mock.calls.at(-1)!;
  expect(canvasPayload.suppressNotification).toBeUndefined();
  expect(
    resolveEventNotificationIntent("chat", canvasPayload, {
      notificationRun: canvasOpts?.notificationRun,
    }),
  ).toMatchObject({ category: "agent-finished" });
});

it("separates persisted statusNoticeOnly from post-append canvas in finalizeChatSendDispatchedReplies", async () => {
  const sessionKey = "agent:main:dashboard:target-dispatched";
  const quietRunId = "run-dispatched-status";
  registerAgentRunContext(quietRunId, { sessionKey });
  const quietHarness = createFinalizerTestContext();
  const injectSpy = vi
    .spyOn(chatTranscriptInject, "appendInjectedAssistantMessageToTranscript")
    .mockImplementation(async (p) => ({
      ok: true,
      messageId: "msg-1",
      message: {
        role: "assistant",
        content: [{ type: "text", text: p.message }],
        ...(p.statusNoticeOnly ? { __openclaw: { statusNotice: true } } : {}),
      },
    }));
  try {
    // 1. Pure /compact status notice -> persisted with statusNoticeOnly: true AND final suppressed
    await finalizeChatSendDispatchedReplies({
      context: quietHarness.context,
      accountId: undefined,
      terminalEntry: undefined,
      emitFirstAssistantServerTiming: () => {},
      deliveredReplies: [
        {
          kind: "final",
          input: { kind: "raw", payload: { text: "⚙️ Compacted: ok", isStatusNotice: true } },
        },
      ],
      foldCommandBlocks: true,
      persistUserTurnTranscript: async () => {},
      suppressReplies: false,
      state: "final",
      session: {
        cfg: {},
        agentId: "main",
        sessionKey,
        backingSessionId: "sess-dispatched",
        clientRunId: quietRunId,
        sessionLoadOptions: { agentId: "main" },
      },
    });
    expect(injectSpy.mock.calls.at(-1)?.[0]?.statusNoticeOnly).toBe(true);
    const [, quietFinal, quietOpts] = quietHarness.broadcast.mock.calls.at(-1)!;
    expect(quietFinal).toMatchObject({ state: "final", suppressNotification: true });
    expect(
      resolveEventNotificationIntent("chat", quietFinal, {
        notificationRun: quietOpts?.notificationRun,
      }),
    ).toBeNull();

    // 2. Canvas arrives DURING the awaited transcript append -> persisted row STILL statusNoticeOnly, broadcast final audible
    const raceRunId = "run-dispatched-canvas-race";
    registerAgentRunContext(raceRunId, { sessionKey });
    const raceHarness = createFinalizerTestContext();
    injectSpy.mockImplementationOnce(async (p) => {
      const run = raceHarness.context.chatRunState.getOrCreate(raceRunId);
      run.canvasBlocks = [{ type: "canvas", ref: "cv_race", title: "Live Card" } as never];
      return {
        ok: true,
        messageId: "msg-race",
        message: {
          role: "assistant",
          content: [{ type: "text", text: p.message }],
          ...(p.statusNoticeOnly ? { __openclaw: { statusNotice: true } } : {}),
        },
      };
    });
    await finalizeChatSendDispatchedReplies({
      context: raceHarness.context,
      accountId: undefined,
      terminalEntry: undefined,
      emitFirstAssistantServerTiming: () => {},
      deliveredReplies: [
        {
          kind: "final",
          input: {
            kind: "raw",
            payload: { text: "🧹 Compaction complete", isCompactionNotice: true },
          },
        },
      ],
      foldCommandBlocks: true,
      persistUserTurnTranscript: async () => {},
      suppressReplies: false,
      state: "final",
      session: {
        cfg: {},
        agentId: "main",
        sessionKey,
        backingSessionId: "sess-dispatched",
        clientRunId: raceRunId,
        sessionLoadOptions: { agentId: "main" },
      },
    });
    expect(injectSpy.mock.calls.at(-1)?.[0]?.statusNoticeOnly).toBe(true);
    const [, raceFinal, raceOpts] = raceHarness.broadcast.mock.calls.at(-1)!;
    expect(raceFinal.suppressNotification).toBeUndefined();
    expect(
      resolveEventNotificationIntent("chat", raceFinal, {
        notificationRun: raceOpts?.notificationRun,
      }),
    ).toMatchObject({ category: "agent-finished" });

    // 3. Error status notice -> neither persisted statusNoticeOnly nor final suppressed
    const errRunId = "run-dispatched-error-status";
    registerAgentRunContext(errRunId, { sessionKey });
    const errHarness = createFinalizerTestContext();
    await finalizeChatSendDispatchedReplies({
      context: errHarness.context,
      accountId: undefined,
      terminalEntry: undefined,
      emitFirstAssistantServerTiming: () => {},
      deliveredReplies: [
        {
          kind: "final",
          input: { kind: "raw", payload: { text: "Failed", isStatusNotice: true, isError: true } },
        },
      ],
      foldCommandBlocks: true,
      persistUserTurnTranscript: async () => {},
      suppressReplies: false,
      state: "final",
      session: {
        cfg: {},
        agentId: "main",
        sessionKey,
        backingSessionId: "sess-dispatched",
        clientRunId: errRunId,
        sessionLoadOptions: { agentId: "main" },
      },
    });
    expect(injectSpy.mock.calls.at(-1)?.[0]?.statusNoticeOnly).toBeUndefined();
    const [, errFinal, errOpts] = errHarness.broadcast.mock.calls.at(-1)!;
    expect(errFinal.suppressNotification).toBeUndefined();
    expect(
      resolveEventNotificationIntent("chat", errFinal, {
        notificationRun: errOpts?.notificationRun,
      }),
    ).toMatchObject({ category: "agent-finished" });
  } finally {
    injectSpy.mockRestore();
  }
});
