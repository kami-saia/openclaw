import { afterEach, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { markReplyOperationUserReplyAccepted } from "../sessions/reply-operation-accepted-reply.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { recordOperationBackendRunId } from "../sessions/session-controller.state.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import {
  captureNotificationRunFacts,
  shouldSuppressRunNotification,
} from "./notification-run-facts.js";
import { buildSourceReplyPayloadState } from "../agents/embedded-agent-runner/run/source-reply-payloads.js";
import { createTruncatedReplyNotice } from "../agents/embedded-agent-runner/run/terminal-notices.js";
import { createChatRunState } from "./server-chat.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";
import { broadcastChatFinal } from "./server-methods/chat-broadcast.js";
import { createChatSendLateReplyFinalizer } from "./server-methods/chat-send-source-finalization.js";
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
