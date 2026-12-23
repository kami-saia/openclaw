import { performance } from "node:perf_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, test, vi } from "vitest";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { captureMethodCall } from "../../../test/helpers/capture-method-call.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { steerActiveSessionWithOptionalDeliveryWait } from "../../agents/embedded-agent-runner/run/attempt-queue-message.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  holdAssistantResponse,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import { createStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import { managedWorktrees, ManagedWorktreeService } from "../../agents/worktrees/service.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import type { executeAgentTurn } from "../../auto-reply/reply/agent-runner-execution.js";
import { MessageInjectionWithdrawnError } from "../../auto-reply/reply/message-injection-authority.js";
import { clearSessionQueues } from "../../auto-reply/reply/queue/cleanup.js";
import { getFollowupQueueDepth } from "../../auto-reply/reply/queue/enqueue.js";
import { getRuntimeConfig } from "../../config/io.js";
import {
  loadSessionEntry,
  loadTranscriptEventsSync,
} from "../../config/sessions/session-accessor.js";
import { assertNoRetainedSessionSharingReads } from "../../config/sessions/session-accessor.sqlite-diagnostics.test-support.js";
import { diagnosticLogger } from "../../logging/diagnostic-runtime.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  getSessionControllerOperation,
  type ReplyOperation,
} from "../../sessions/session-controller.js";
import {
  captureSessionTarget,
  captureSessionControllerSettlement,
} from "../../sessions/session-controller.lifecycle.js";
import {
  isRpcSourceQueued,
  requestRpcSourceCancellation,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { extractTextFromChatContent } from "../../shared/chat-content.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { initializeRepository } from "../server.sessions.create.projects.test-support.js";
import { gatewayProfile } from "../server/client-fixtures.test-support.js";
import { createOperatorWsClient } from "../server/ws-connection/authenticated-request-dispatch.test-support.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { dispatchInboundMessageMock, testState } from "../test-helpers.js";
import {
  directSessionReq,
  setupGatewaySessionsHandlerTestHarness,
} from "../test/server-sessions.test-helpers.js";
import { loadRealChatDispatch, successfulChatTurn } from "./chat-send-authority.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const runtime = vi.hoisted(() => ({ execute: vi.fn<typeof executeAgentTurn>() }));
registerAgentSessionLoopTestLifecycle();

vi.mock("../../auto-reply/reply/agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/agent-runner-execution.js")>()),
  executeAgentTurn: runtime.execute,
}));

function createRequestClients(nativeId?: "openclaw-macos" | "openclaw-android") {
  const profile = ensureGatewayOwnerProfile("Gateway Owner");
  const client = {
    ...createOperatorWsClient({
      connId: "prestart-owner",
      clientInfo: nativeId
        ? { id: nativeId, mode: "ui" }
        : { id: "openclaw-control-ui", mode: "webchat" },
      scopes: ["operator.write"],
    }),
    usesSharedGatewayAuth: true,
    authenticatedUserProfile: gatewayProfile(profile.id, profile.displayName, profile.updatedAt),
    internal: {
      authenticatedOperator: true as const,
      operatorRoleActor: { kind: "system" as const },
    },
  };
  const clients = new Set<GatewayClient & { connId: string }>([client]);
  return {
    client,
    clients,
    getClientConnIds: (filter?: (client: GatewayClient) => boolean) =>
      new Set(
        [...clients].filter((entry) => !filter || filter(entry)).map((entry) => entry.connId),
      ),
  };
}

function expectSingleUserInput(storePath: string, sessionKey: string, text: string) {
  const scope = { agentId: "main", sessionKey, storePath };
  const entry = expectDefined(loadSessionEntry(scope), "session");
  const events = loadTranscriptEventsSync({ ...scope, sessionId: entry.sessionId });
  expect(
    events.filter(
      (event) =>
        isRecord(event) &&
        isRecord(event.message) &&
        event.message.role === "user" &&
        extractTextFromChatContent(event.message.content) === text,
    ),
  ).toHaveLength(1);
}

function clearFixture(storePath: string, sessionKey?: string) {
  if (sessionKey) {
    clearSessionQueues(
      [sessionKey],
      "reset",
      captureSessionTarget({ storeScope: storePath, sessionKey, agentId: "main" }),
    );
  }
}

function resetFixture(clients: Set<GatewayClient & { connId: string }>) {
  clients.clear();
  dispatchInboundMessageMock.mockReset();
  runtime.execute.mockReset();
}

test.for([
  "accepted",
  "unavailable",
  "rejected",
  "withdrawn",
  "long-tool",
  "app-long-tool",
] as const)(
  "preserves steering through preparation and active tools when injection is %s",
  async (injection, { signal }) => {
    using warning = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
    const realDispatch = await loadRealChatDispatch();
    const workspace = await initializeRepository(tempDirs.make("openclaw-prestart-steer-"), "repo");
    testState.agentConfig = { workspace };
    const { storePath } = await createSessionStoreDir();
    const preparing = createDeferred();
    const releaseWorkspace = createDeferred();
    const releaseRun = createDeferred();
    const attachBackend = createDeferred();
    const runtimeStarted = createDeferred();
    const inputQueued = createDeferred();
    const steerAccepted = createDeferred();
    const steerDeclined = createDeferred();
    const releaseSteerCommit = createDeferred();
    const steerTerminal = createDeferred<Record<string, unknown>>();
    const followupStarted = createDeferred();
    const releaseFollowup = createDeferred();
    const queuedSettled = createDeferred();
    const dispatchSettled = createDeferred();
    const steeringDispatchFinished = createDeferred();
    const steerRunId = "prestart-steer-input";
    const steerText = "Steer: include the regression proof.";
    const consumed: Array<{ runId: string; text: string }> = [];
    const earlyTerminals: boolean[] = [];
    const expectUnconsumed = () => {
      expect(consumed).toEqual([]);
      expect(earlyTerminals).toEqual([]);
    };
    let operation: ReplyOperation | undefined;
    let sessionKey: string | undefined;
    let steerSource: RpcSourceRef | undefined;
    let deadline: (() => void) | undefined;
    let backingRun: Promise<void> | undefined;
    const appLongTool = injection === "app-long-tool";
    const longTool = injection === "long-tool" || appLongTool;
    let toolSignal: AbortSignal | undefined;
    const toolStarted = createDeferred();
    const provider = holdAssistantResponse("Original work completed.");
    const nativeSession =
      injection === "withdrawn" || longTool
        ? (
            await createTestSession({
              customTools: longTool
                ? [
                    {
                      ...createStubTool("hold"),
                      interruptible: true,
                      execute: async (_id, _params, abortSignal) => {
                        toolSignal = abortSignal;
                        toolStarted.resolve();
                        await releaseSteerCommit.promise;
                        return { content: [{ type: "text", text: "Tool complete" }], details: {} };
                      },
                    },
                  ]
                : undefined,
            })
          ).session
        : undefined;
    const originalSetTimeout = globalThis.setTimeout;
    const timerSpy =
      injection === "withdrawn"
        ? vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
            if (delay === 120_000) {
              deadline = () => callback(...args);
            }
            return originalSetTimeout(callback, delay, ...args);
          })
        : undefined;
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const logGateway = { ...createSubsystemLogger("test/gateway"), info: vi.fn() };
    const { client, clients, getClientConnIds } = createRequestClients(
      appLongTool ? "openclaw-android" : longTool ? "openclaw-macos" : undefined,
    );
    const context = {
      getClientConnIds,
      logGateway,
      getSessionEventSubscriberConnIds: () => new Set(["custody-observer"]),
      broadcastToConnIds: vi.fn((event: string, payload: unknown) => {
        if (
          event === "sessions.changed" &&
          isRecord(payload) &&
          payload.sessionKey === sessionKey &&
          payload.reason === "agent.input.settled" &&
          isRpcSourceQueued(rpcSourceTesting.get(steerRunId))
        ) {
          dispatchSettled.resolve();
        }
      }),
      broadcast: vi.fn((event: string, payload: unknown) => {
        if (
          event === "chat" &&
          isRecord(payload) &&
          payload.runId === steerRunId &&
          (payload.state === "final" || payload.state === "error" || payload.state === "aborted")
        ) {
          earlyTerminals.push(consumed.length === 0);
          steerTerminal.resolve(payload);
        }
      }),
    };
    const request = { context, client };
    const readInputCustody = async () => {
      const response = await directSessionReq<{
        pendingInputs: ChatPendingInputsPage;
        inputReceipts: ChatInputReceipts;
      }>("chat.history", { agentId: "main", sessionKey, inputRunIds: [steerRunId] }, request);
      expect(response.ok, JSON.stringify(response.error)).toBe(true);
      const history = expectDefined(response.payload, "input history");
      return {
        input: expectDefined(
          history.pendingInputs.items.find((input) => input.runId === steerRunId),
          "pending steering input",
        ),
        receipt: expectDefined(
          history.inputReceipts.find((receipt) => receipt.runId === steerRunId),
          "steering receipt",
        ),
        queuedCount: history.pendingInputs.queuedCount,
      };
    };
    const pendingCustody = async (soft = false) => {
      const custody = await readInputCustody();
      const check = soft ? expect.soft : expect;
      check(custody.input).not.toHaveProperty("queued");
      check(custody.receipt).toEqual({
        runId: steerRunId,
        state: "pending",
      });
      check(custody.queuedCount).toBe(0);
      return custody;
    };
    const createWorktree = captureMethodCall("createWithOutcome")(ManagedWorktreeService.prototype);
    const worktreeSpy = vi
      .spyOn(ManagedWorktreeService.prototype, "createWithOutcome")
      .mockImplementation(async function (this: ManagedWorktreeService, params) {
        preparing.resolve();
        await releaseWorkspace.promise;
        return createWorktree(this, params);
      });
    runtime.execute.mockImplementation(async ({ followupRun, opts, replyOperation }) => {
      const runId = expectDefined(opts?.runId, "runtime run ID");
      if (!operation) {
        operation = expectDefined(replyOperation, "initial reply admission");
        if (nativeSession) {
          if (longTool) {
            streamMocks.streamSimple
              .mockImplementationOnce((model) =>
                createAssistantResultStream(
                  createAssistant(
                    model,
                    [{ type: "toolCall", id: "held", name: "hold", arguments: {} }],
                    "toolUse",
                  ),
                ),
              )
              .mockImplementation((model) =>
                createAssistantResultStream(createAssistant(model, "Done")),
              );
            nativeSession.subscribe((event) => {
              if (event.type === "message_end" && event.message.role === "user") {
                const text = extractTextFromChatContent(event.message.content);
                if (text?.includes(steerText)) {
                  consumed.push({ runId, text });
                }
              }
            });
          } else {
            streamMocks.streamSimple.mockImplementation(() => provider.response);
          }
          backingRun = nativeSession.prompt("Continue the original backing work.");
          if (longTool) {
            await toolStarted.promise;
          } else {
            await vi.waitFor(() => expect(streamMocks.streamSimple).toHaveBeenCalledOnce());
          }
        }
        runtimeStarted.resolve();
        await attachBackend.promise;
        operation.attachBackend({
          kind: "embedded",
          runId,
          supportsTranscriptCommitWait: true,
          terminalReplyExpectation: followupRun.run.terminalReplyExpectation,
          toolAuthorityFingerprint: operation.bindToolAuthorityRoute(followupRun.run),
          cancel: () => {},
          messageInjectionV2: {
            version: 2,
            isAvailable: () => {
              if (injection === "unavailable") {
                steerDeclined.resolve();
              }
              return injection !== "unavailable";
            },
            queueMessage: async (text, options, assertCurrent) => {
              assertCurrent();
              if (nativeSession) {
                return steerActiveSessionWithOptionalDeliveryWait(
                  nativeSession,
                  text,
                  {
                    ...options,
                    ...(injection === "withdrawn" ? { deliveryTimeoutMs: 120_000 } : {}),
                    onQueueAccepted: (accepted) => {
                      options?.onQueueAccepted?.(accepted);
                      if (accepted) {
                        steerAccepted.resolve();
                      }
                    },
                  },
                  sessionKey,
                  () => {
                    assertCurrent();
                    return true;
                  },
                );
              }
              if (injection === "rejected") {
                steerDeclined.resolve();
                throw new Error("Runtime declined late steering");
              }
              options?.onQueueAccepted?.(true);
              steerAccepted.resolve();
              await releaseSteerCommit.promise;
              assertCurrent();
              await options?.userTurnTranscriptRecorder?.persistApproved();
              consumed.push({ runId, text });
            },
          },
        });
        await releaseRun.promise;
      } else {
        opts?.onAgentRunStart?.(runId);
        await expectDefined(
          followupRun.userTurnTranscriptRecorder,
          "queued input",
        ).persistApproved();
        consumed.push({ runId, text: followupRun.prompt });
        followupStarted.resolve();
        await releaseFollowup.promise;
      }
      return successfulChatTurn(runId, "Included the regression proof.");
    });
    dispatchInboundMessageMock.mockImplementation(async (raw: unknown) => {
      const params = raw as Parameters<typeof dispatchInboundMessage>[0];
      if (params.replyOptions?.runId === steerRunId) {
        const lifecycle = expectDefined(params.replyOptions.turnAdoptionLifecycle, "input custody");
        const onDeferred = expectDefined(lifecycle.onDeferred, "queued input admission");
        lifecycle.onDeferred = (...args) => {
          const admitted = onDeferred(...args);
          inputQueued.resolve();
          return admitted;
        };
        const onSettled = lifecycle.onSettled;
        lifecycle.onSettled = async () => {
          await onSettled?.();
          queuedSettled.resolve();
        };
      }
      try {
        return await realDispatch(params);
      } finally {
        if (params.replyOptions?.runId === steerRunId) {
          steeringDispatchFinished.resolve();
        }
      }
    });
    try {
      const created = await directSessionReq<{ key: string; runId: string }>(
        "sessions.create",
        {
          agentId: "main",
          cwd: workspace,
          worktree: true,
          worktreeName: "prestart",
          message: "Implement the original task.",
        },
        request,
      );
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
      const createdSession = expectDefined(created.payload, "created session response");
      sessionKey = createdSession.key;
      await withinTest(preparing.promise, signal);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey, storePath })?.pendingWorktree,
      ).toBeDefined();
      expect(getSessionControllerOperation(sessionKey)).toBeUndefined();
      if (longTool) {
        releaseWorkspace.resolve();
        attachBackend.resolve();
        await withinTest(runtimeStarted.promise, signal);
      }
      const sentAt = process.hrtime.bigint();
      const sent = await directSessionReq<{ runId: string; status: string }>(
        "chat.send",
        {
          agentId: "main",
          sessionKey,
          message: steerText,
          ...(appLongTool ? {} : { queueMode: "steer" }),
          deliver: false,
          idempotencyKey: steerRunId,
        },
        request,
      );
      expect(sent).toMatchObject({ ok: true, payload: { runId: steerRunId, status: "started" } });
      const ackMs = Number(process.hrtime.bigint() - sentAt) / 1e6;
      const steerEntry = expectDefined(
        rpcSourceTesting.get(steerRunId),
        "steer source registration",
      );
      steerSource = steerEntry;
      expect(earlyTerminals).toEqual([]);
      if (!longTool) {
        expect(steerEntry.input.custody.enqueued).not.toBe(true);
      }
      const staged = await pendingCustody();
      expect(staged.input).toMatchObject({ state: "queued", runId: steerRunId });
      if (longTool) {
        console.info("steer visibility", {
          ackMs,
          pendingReceiptMs: Number(process.hrtime.bigint() - sentAt) / 1e6,
        });
      }
      clock = 15_800;
      releaseWorkspace.resolve();
      if (!longTool) {
        await withinTest(inputQueued.promise, signal);
      }
      await withinTest(runtimeStarted.promise, signal);
      expect(isRpcSourceQueued(rpcSourceTesting.get(steerRunId))).toBe(true);
      expect(operation?.phase).toBe("running");
      expectUnconsumed();
      await pendingCustody(true);
      attachBackend.resolve();
      await withinTest(
        (injection === "accepted" || nativeSession ? steerAccepted : steerDeclined).promise,
        signal,
      );
      expectUnconsumed();
      expect(rpcSourceTesting.get(steerRunId)).toBe(steerEntry);
      expect(isRpcSourceQueued(steerEntry)).toBe(true);
      if (injection === "accepted" || longTool) {
        if (longTool) {
          expect(nativeSession?.getSteeringMessages()).toHaveLength(1);
          // An ordinary app send interrupts the tool; an explicit Steer waits for it.
          expect(toolSignal?.aborted).toBe(appLongTool);
        }
        await pendingCustody(true);
        releaseSteerCommit.resolve();
        const terminal = await withinTest(steerTerminal.promise, signal);
        expect(terminal.state).toBe("final");
        expect(terminal.message).toBeUndefined();
        expect(consumed).toEqual([
          { runId: createdSession.runId, text: expect.stringContaining(steerText) },
        ]);
        expect(earlyTerminals).toEqual([false]);
        expect(runtime.execute).toHaveBeenCalledOnce();
      } else {
        if (nativeSession) {
          expect(nativeSession.getSteeringMessages()).toHaveLength(1);
          const settlement = expectDefined(
            steerEntry.input.injection,
            "native steer custody",
          ).settled;
          clock += 120_000;
          expectDefined(deadline, "embedded transcript delivery deadline")();
          expect(await withinTest(settlement, signal)).toBe(false);
          expect(nativeSession.getSteeringMessages()).toEqual([]);
          expect(isRpcSourceQueued(rpcSourceTesting.get(steerRunId))).toBe(true);
          await withinTest(steeringDispatchFinished.promise, signal);
          expect(warning).toHaveBeenCalledWith(
            "steering rejected; applying follow-up policy",
            expect.objectContaining({
              error: "queued steering message was not committed to the transcript before timeout",
            }),
          );
        }
        await withinTest(dispatchSettled.promise, signal);
        const fallback = await pendingCustody();
        expect(fallback.input).toMatchObject({
          runId: steerRunId,
          state: "queued",
          steerNow: { status: "blocked" },
        });
        expect(runtime.execute).toHaveBeenCalledOnce();
        expectUnconsumed();
        clock += 500;
        provider.release();
        await backingRun;
        expectDefined(operation, "initial run owner").complete();
        releaseRun.resolve();
        await withinTest(followupStarted.promise, signal);
        expect(runtime.execute).toHaveBeenCalledTimes(2);
        expect(consumed).toEqual([{ runId: steerRunId, text: expect.stringContaining(steerText) }]);
        expect(consumed[0]?.runId).not.toBe(createdSession.runId);
        expect(earlyTerminals).toEqual([]);
        releaseFollowup.resolve();
        await withinTest(queuedSettled.promise, signal);
        expect(earlyTerminals).toEqual([false]);
        expect(context.broadcast).toHaveBeenCalledWith(
          "chat",
          expect.objectContaining({ runId: steerRunId, state: "final" }),
          expect.objectContaining({ sessionKeys: [sessionKey] }),
        );
      }
      expect(getFollowupQueueDepth(sessionKey)).toBe(0);
      await vi.waitFor(() =>
        expect(
          logGateway.info.mock.calls
            .filter(([message]) => message.startsWith("slow chat send"))
            .map(([message]) => message.match(/stage=(\w+)/)?.[1])
            .toSorted((left, right) => (left ?? "").localeCompare(right ?? "")),
        ).toEqual(injection === "accepted" || longTool ? ["steer"] : ["queued", "startup"]),
      );
      if (injection === "withdrawn") {
        const { sessionId } = expectDefined(
          loadSessionEntry({ agentId: "main", sessionKey, storePath }),
          "withdrawn input session",
        );
        expect(logGateway.info).toHaveBeenCalledWith(
          expect.stringContaining(`stage=queued sessionId=${sessionId} runId=${steerRunId}`),
        );
      }
      expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(longTool && !appLongTool ? 1 : 2);
      expectSingleUserInput(storePath, sessionKey, steerText);
    } finally {
      if (steerSource) {
        requestRpcSourceCancellation(steerSource, "test cleanup");
      }
      const released = captureSessionControllerSettlement({
        scope: storePath,
        identities: [sessionKey],
      });
      releaseWorkspace.resolve();
      attachBackend.resolve();
      releaseSteerCommit.resolve();
      releaseFollowup.resolve();
      timerSpy?.mockRestore();
      provider.release();
      await backingRun;
      clearFixture(storePath, sessionKey);
      operation?.complete();
      releaseRun.resolve();
      await released;
      worktreeSpy.mockRestore();
      resetFixture(clients);
      if (sessionKey) {
        const owned = await managedWorktrees.findLiveByOwner("session", sessionKey);
        if (owned) {
          await managedWorktrees.remove({
            id: owned.id,
            reason: "test-cleanup",
            allowSnapshotLoss: true,
          });
        }
      }
      testState.agentConfig = undefined;
      now.mockRestore();
    }
    assertNoRetainedSessionSharingReads();
  },
);

test("queues a fresh follow-up while stopped preparation still owns the reply slot", async ({
  signal,
}) => {
  const realDispatch = await loadRealChatDispatch();
  testState.agentConfig = { workspace: tempDirs.make("openclaw-stopped-preparation-") };
  const { storePath } = await createSessionStoreDir();
  const preparationStarted = createDeferred();
  const initialAborted = createDeferred();
  const releasePreparation = createDeferred();
  const followupDispatched = createDeferred();
  const followupStarted = createDeferred();
  const followupFinished = createDeferred();
  const followupRunId = "after-stopped-preparation";
  const followupText = "Continue with the new request.";
  let operation: ReplyOperation | undefined;
  let stopping: ReturnType<typeof directSessionReq> | undefined;
  let sessionKey: string | undefined;
  const consumed: string[] = [];
  const { client, clients, getClientConnIds } = createRequestClients();
  const context = {
    getClientConnIds,
    broadcast: vi.fn((event: string, payload: unknown) => {
      if (
        event === "chat" &&
        isRecord(payload) &&
        payload.runId === followupRunId &&
        payload.state === "final"
      ) {
        followupFinished.resolve();
      }
    }),
  };
  const request = { client, context };
  runtime.execute.mockImplementation(async ({ followupRun, opts, replyOperation }) => {
    const runId = expectDefined(opts?.runId, "runtime run ID");
    if (!operation) {
      operation = expectDefined(replyOperation, "initial reply owner");
      operation.abortSignal.addEventListener("abort", () => initialAborted.resolve(), {
        once: true,
      });
      preparationStarted.resolve();
      await releasePreparation.promise;
      operation.abortSignal.throwIfAborted();
    } else {
      opts?.onAgentRunStart?.(runId);
      await expectDefined(
        followupRun.userTurnTranscriptRecorder,
        "follow-up input",
      ).persistApproved();
      consumed.push(followupRun.prompt);
      followupStarted.resolve();
    }
    return successfulChatTurn(runId, "The new request completed.");
  });
  dispatchInboundMessageMock.mockImplementation(async (raw: unknown) => {
    const params = raw as Parameters<typeof dispatchInboundMessage>[0];
    try {
      return await realDispatch(params);
    } finally {
      if (params.replyOptions?.runId === followupRunId) {
        followupDispatched.resolve();
      }
    }
  });
  try {
    const created = await directSessionReq<{ key: string; runId: string }>(
      "sessions.create",
      { agentId: "main", message: "Prepare the initial request." },
      request,
    );
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    const session = expectDefined(created.payload, "created session");
    sessionKey = session.key;
    await withinTest(preparationStarted.promise, signal);
    stopping = directSessionReq("chat.abort", { sessionKey, runId: session.runId }, request);
    await withinTest(initialAborted.promise, signal);
    expect(operation?.abortSignal.aborted).toBe(true);
    expect(getSessionControllerOperation(sessionKey)).toBe(operation);
    const sent = await directSessionReq(
      "chat.send",
      { sessionKey, message: followupText, idempotencyKey: followupRunId },
      request,
    );
    expect(sent).toMatchObject({ ok: true, payload: { runId: followupRunId, status: "started" } });
    await withinTest(followupDispatched.promise, signal);
    expect(consumed).toEqual([]);
    expect(isRpcSourceQueued(rpcSourceTesting.get(followupRunId))).toBe(true);
    expect(runtime.execute).toHaveBeenCalledOnce();
    expect(getSessionControllerOperation(sessionKey)).toBe(operation);
    releasePreparation.resolve();
    const stopped = await withinTest(stopping, signal);
    expect(stopped.ok, JSON.stringify(stopped.error)).toBe(true);
    await withinTest(followupStarted.promise, signal);
    await withinTest(followupFinished.promise, signal);
    expect(consumed).toEqual([expect.stringContaining(followupText)]);
    expect(runtime.execute).toHaveBeenCalledTimes(2);
    expect(operation?.result).toMatchObject({ kind: "aborted", code: "aborted_by_user" });
    expectSingleUserInput(storePath, sessionKey, followupText);
  } finally {
    const released = captureSessionControllerSettlement({
      scope: storePath,
      identities: [sessionKey],
    });
    releasePreparation.resolve();
    clearFixture(storePath, sessionKey);
    await Promise.all([released, stopping]);
    resetFixture(clients);
    testState.agentConfig = undefined;
  }
});

async function runNativeBurst(
  signal: AbortSignal,
  options: {
    refuseFirst: false | "before-attempt" | "during-attempt";
    /** The runtime takes every message, then Stop closes steering before any is saved. */
    stopAfterAccept?: "session" | "run";
    /** How the turn is held while the burst arrives; a compaction restart detaches its backend. */
    hold?: "memory-save" | "restart";
    /** Decides how that hold ends. */
    endPause?: (paused: {
      operation: ReplyOperation;
      backend: Parameters<ReplyOperation["attachBackend"]>[0];
      runId: string;
      sessionKey: string;
      received: readonly unknown[];
      request: (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean }>;
    }) => Promise<void> | void;
  },
  check: (result: {
    received: Array<{ text: string; timing: string | undefined }>;
    texts: string[];
    sessionKey: string;
    later: string[];
    finishFirstTurn: () => void;
    readPending: () => Promise<ChatPendingInputsPage>;
  }) => Promise<void> | void,
) {
  const realDispatch = await loadRealChatDispatch();
  testState.agentConfig = { workspace: tempDirs.make("openclaw-native-burst-") };
  const { storePath } = await createSessionStoreDir();
  const started = createDeferred();
  const releaseRun = createDeferred();
  const texts = ["Burst one.", "Burst two.", "Burst three."];
  const settled = new Map(texts.map((_, index) => ["native-burst-" + index, createDeferred()]));
  const received: Array<{ text: string; timing: string | undefined }> = [];
  const later: string[] = [];
  const permissionReleases: Array<() => void> = [];
  let refusing = options.refuseFirst === "before-attempt";
  let declineNext = options.refuseFirst === "during-attempt";
  const attempted = createDeferred();
  const decline = createDeferred();
  const closed = createDeferred();
  let operation: ReplyOperation | undefined;
  let backend: Parameters<ReplyOperation["attachBackend"]>[0] | undefined;
  let firstRunId = "";
  let sessionKey: string | undefined;
  const { client, clients, getClientConnIds } = createRequestClients("openclaw-android");
  const request = { client, context: { getClientConnIds, broadcast: vi.fn() } };
  runtime.execute.mockImplementation(async ({ followupRun, opts, replyOperation }) => {
    const runId = expectDefined(opts?.runId, "runtime run ID");
    if (operation) {
      opts?.onAgentRunStart?.(runId);
      await followupRun.userTurnTranscriptRecorder?.persistApproved();
      later.push(followupRun.prompt);
      return successfulChatTurn(runId, "Later turn.");
    }
    operation = expectDefined(replyOperation, "initial reply owner");
    firstRunId = runId;
    backend = {
      kind: "embedded",
      runId,
      supportsTranscriptCommitWait: true,
      terminalReplyExpectation: followupRun.run.terminalReplyExpectation,
      toolAuthorityFingerprint: operation.bindToolAuthorityRoute(followupRun.run),
      cancel: () => closed.resolve(),
      messageInjectionV2: {
        version: 2,
        isAvailable: () => !refusing,
        queueMessage: async (text, injection, assertCurrent) => {
          assertCurrent();
          if (declineNext) {
            declineNext = false;
            attempted.resolve();
            await decline.promise;
            throw new Error("Runtime declined late steering");
          }
          received.push({ text, timing: injection?.steeringTiming });
          injection?.onQueueAccepted?.(true);
          if (options.stopAfterAccept) {
            await closed.promise;
            throw new MessageInjectionWithdrawnError(
              "active session stopped accepting steering",
              "steering_closed",
            );
          }
          await injection?.userTurnTranscriptRecorder?.persistApproved();
        },
      },
    };
    operation.attachBackend(backend);
    started.resolve();
    await releaseRun.promise;
    return successfulChatTurn(runId, "Original work completed.");
  });
  dispatchInboundMessageMock.mockImplementation(async (raw: unknown) => {
    const params = raw as Parameters<typeof dispatchInboundMessage>[0];
    try {
      return await realDispatch(params);
    } finally {
      settled.get(params.replyOptions?.runId ?? "")?.resolve();
    }
  });
  try {
    const created = await directSessionReq<{ key: string }>(
      "sessions.create",
      { agentId: "main", message: "Do the original work." },
      request,
    );
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    const key = expectDefined(created.payload, "created session").key;
    sessionKey = key;
    await withinTest(started.promise, signal);
    if (options.hold === "restart") {
      expectDefined(operation, "running turn").detachBackend(expectDefined(backend, "backend"));
    } else if (options.hold) {
      expectDefined(operation, "running turn").setPhase("memory_flushing");
    }
    for (const [index, message] of texts.entries()) {
      const idempotencyKey = "native-burst-" + index;
      const params = { sessionKey: key, message, idempotencyKey };
      // The live Gateway authorizes every send separately, so each carries its own permission.
      const { authorization, error } = await resolveSessionMutationAuthorizationAsync({
        client,
        method: "chat.send",
        requestParams: params,
        context: { getRuntimeConfig } as GatewayRequestContext,
      });
      expect(error).toBeNull();
      const retainForRun = expectDefined(authorization?.retainForRun, "run permission");
      vi.spyOn(expectDefined(authorization, "authorization"), "retainForRun").mockImplementation(
        () => {
          const held = retainForRun();
          const release = vi.fn(held?.release);
          permissionReleases.push(release);
          return { ...held!, release };
        },
      );
      const sent = await directSessionReq("chat.send", params, {
        ...request,
        sessionMutationAuthorization: expectDefined(authorization, "send authorization"),
      });
      authorization?.release?.();
      expect(sent).toMatchObject({ ok: true, payload: { status: "started" } });
      if (refusing) {
        await withinTest(expectDefined(settled.get(idempotencyKey), "dispatch").promise, signal);
        refusing = false;
      }
    }
    if (options.endPause) {
      await vi.waitFor(() => {
        for (const id of settled.keys()) {
          expect(rpcSourceTesting.get(id)?.input.injection).toBeDefined();
        }
      }, 10_000);
      await options.endPause({
        operation: expectDefined(operation, "paused turn"),
        backend: expectDefined(backend, "paused backend"),
        runId: firstRunId,
        sessionKey: key,
        received,
        request: (method, params) => directSessionReq(method, params, request),
      });
    }
    if (options.stopAfterAccept) {
      await vi.waitFor(() => expect(received).toHaveLength(texts.length), 10_000);
      const stopped =
        options.stopAfterAccept === "session"
          ? await directSessionReq("sessions.abort", { key }, request)
          : await directSessionReq("chat.abort", { sessionKey: key, runId: firstRunId }, request);
      expect(stopped).toMatchObject({ ok: true });
    }
    if (options.refuseFirst === "during-attempt") {
      await withinTest(attempted.promise, signal);
      // All three are in flight at once: the first undecided, the others behind it.
      await vi.waitFor(() => {
        for (const id of settled.keys()) {
          expect(rpcSourceTesting.get(id)?.input.injection).toBeDefined();
        }
      }, 10_000);
      expect(received).toEqual([]);
      decline.resolve();
    }
    await withinTest(Promise.all([...settled.values()].map(({ promise }) => promise)), signal);
    expect(runtime.execute).toHaveBeenCalledOnce();
    await check({
      received,
      texts,
      sessionKey: key,
      later,
      finishFirstTurn: () => {
        operation?.complete();
        releaseRun.resolve();
      },
      readPending: async () => {
        const history = await directSessionReq<{ pendingInputs: ChatPendingInputsPage }>(
          "chat.history",
          { agentId: "main", sessionKey: key },
          request,
        );
        return expectDefined(history.payload, "input history").pendingInputs;
      },
    });
  } finally {
    const released = captureSessionControllerSettlement({
      scope: storePath,
      identities: [sessionKey],
    });
    decline.resolve();
    closed.resolve();
    clearFixture(storePath, sessionKey);
    operation?.complete();
    releaseRun.resolve();
    await released;
    resetFixture(clients);
    testState.agentConfig = undefined;
  }
  // Every send held its own permission and gave it back exactly once.
  expect(permissionReleases.length).toBeGreaterThanOrEqual(texts.length);
  for (const release of permissionReleases) {
    expect(release).toHaveBeenCalledOnce();
  }
}

test("steers a native app burst into the running turn without waiting for its tools", async ({
  signal,
}) => {
  await runNativeBurst(signal, { refuseFirst: false }, ({ received, texts, sessionKey }) => {
    expect(received).toEqual(
      texts.map((text) => ({ text: expect.stringContaining(text), timing: undefined })),
    );
    expect(getFollowupQueueDepth(sessionKey)).toBe(0);
  });
});

test.for(["before-attempt", "during-attempt"] as const)(
  "answers native app messages the running turn refused %s in one later turn",
  async (refuseFirst, { signal }) => {
    await runNativeBurst(
      signal,
      { refuseFirst },
      async ({ received, texts, sessionKey, later, finishFirstTurn, readPending }) => {
        expect(received).toEqual([]);
        expect(getFollowupQueueDepth(sessionKey)).toBe(texts.length);
        finishFirstTurn();
        await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(0), 10_000);
        await vi.waitFor(async () => expect((await readPending()).items).toEqual([]), 10_000);
        // The input row settles before the later turn records its prompt.
        await vi.waitFor(() => {
          for (const text of texts) {
            expect(later.join("\n")).toContain(text);
          }
        }, 10_000);
        expect(later).toHaveLength(1);
        const positions = texts.map((text) => later[0]?.indexOf(text) ?? -1);
        expect(positions).not.toContain(-1);
        expect(positions).toEqual(positions.toSorted((left, right) => left - right));
      },
    );
  },
);

test.for(["memory-save", "restart"] as const)(
  "steers a native app burst sent during a %s once the turn resumes",
  async (hold, { signal }) => {
    await runNativeBurst(
      signal,
      {
        refuseFirst: false,
        hold,
        endPause: ({ operation, backend, received }) => {
          expect(received).toEqual([]);
          if (hold === "restart") {
            operation.attachBackend({ ...backend });
          } else {
            operation.setPhase("running");
          }
        },
      },
      ({ received, texts, sessionKey, later }) => {
        expect(received).toEqual(
          texts.map((text) => ({ text: expect.stringContaining(text), timing: undefined })),
        );
        expect(getFollowupQueueDepth(sessionKey)).toBe(0);
        expect(later).toEqual([]);
      },
    );
  },
);

test.for([
  { target: "session", hold: "memory-save" },
  { target: "run", hold: "memory-save" },
  { target: "session", hold: "restart" },
  { target: "run", hold: "restart" },
] as const)(
  "keeps a native app burst sent during a $hold when Stop names the $target",
  async ({ target, hold }, { signal }) => {
    await runNativeBurst(
      signal,
      {
        refuseFirst: false,
        hold,
        endPause: async ({ operation, runId, sessionKey, request }) => {
          const stopped =
            target === "session"
              ? await request("sessions.abort", { key: sessionKey })
              : await request("chat.abort", { sessionKey, runId });
          expect(stopped).toMatchObject({ ok: true });
          expect(operation.result).toMatchObject({ kind: "aborted", code: "aborted_by_user" });
        },
      },
      async ({ received, texts, sessionKey, later, finishFirstTurn, readPending }) => {
        expect(received).toEqual([]);
        expect(getFollowupQueueDepth(sessionKey)).toBe(texts.length);
        finishFirstTurn();
        await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(0), 10_000);
        await vi.waitFor(async () => expect((await readPending()).items).toEqual([]), 10_000);
        // The input row settles before the later turn records its prompt.
        await vi.waitFor(() => {
          for (const text of texts) {
            expect(later.join("\n")).toContain(text);
          }
        }, 10_000);
        expect(later).toHaveLength(1);
        for (const text of texts) {
          expect(later[0]?.split(text)).toHaveLength(2);
        }
      },
    );
  },
);

test.for(["session", "run"] as const)(
  "answers accepted native app messages in one later turn when Stop names the %s",
  async (stopAfterAccept, { signal }) => {
    await runNativeBurst(
      signal,
      { refuseFirst: false, stopAfterAccept },
      async ({ texts, sessionKey, later, finishFirstTurn, readPending }) => {
        finishFirstTurn();
        await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(0), 10_000);
        await vi.waitFor(async () => expect((await readPending()).items).toEqual([]), 10_000);
        // The input row settles before the later turn records its prompt.
        await vi.waitFor(() => {
          for (const text of texts) {
            expect(later.join("\n")).toContain(text);
          }
        }, 10_000);
        expect(later).toHaveLength(1);
        for (const text of texts) {
          expect(later[0]?.split(text)).toHaveLength(2);
        }
      },
    );
  },
);
