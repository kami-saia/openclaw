import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";
import { createSessionMessageSubscriberRegistry } from "./server-chat-state.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const ALL_OPERATOR_SCOPES = [
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.pairing",
  "operator.questions",
];

describe("per-socket screen-off quiet mode", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("delivers only allowlisted events with contiguous seq to quiet sockets while normal peers stay untouched", () => {
    const quietPeer = createBroadcastPeer("quiet-phone", true, {
      scopes: ALL_OPERATOR_SCOPES,
      caps: [GATEWAY_CLIENT_CAPS.PRESENCE_DELTAS],
    });
    const normalPeer = createBroadcastPeer("desktop", true, {
      scopes: ALL_OPERATOR_SCOPES,
      caps: [GATEWAY_CLIENT_CAPS.PRESENCE_DELTAS],
    });
    const { broadcast } = broadcastFor([quietPeer, normalPeer], {
      preparePresenceProjection: (presence) => () => presence,
    });

    // Establish a presence baseline before sleeping so wake continuity is verified too.
    broadcast("presence", { presence: [] }, { stateVersion: { presence: 1 } });
    expect(quietPeer.client.presenceSnapshot?.version).toBe(1);
    expect(quietPeer.frames.map((f) => [f.event, f.seq])).toEqual([["presence", 1]]);

    quietPeer.client.quiet = true;

    const suppressed: Array<[string, unknown, Record<string, unknown>?]> = [
      ["chat", { sessionKey: "agent:main:a", runId: "r1", state: "delta", deltaText: "hi" }],
      ["chat", { sessionKey: "agent:main:a", runId: "r1", state: "status", phase: "thinking" }],
      ["chat", "non-plain-payload"],
      ["session.tool", { sessionKey: "agent:main:a", runId: "r1", stream: "tool", data: {} }],
      ["session.message", { sessionKey: "agent:main:a", message: { role: "assistant" } }],
      ["sessions.changed", { sessionKey: "agent:main:a" }],
      ["sessions.processes.changed", { sessionKey: "agent:main:a" }],
      ["agent", { sessionKey: "agent:main:a", runId: "r1", stream: "assistant", data: {} }],
      ["session.observer", { sessionKey: "agent:main:a" }],
      ["presence", { presence: [] }, { stateVersion: { presence: 2 } }],
      ["node.presence", { nodeId: "n1" }],
      ["node.hostStats", { nodeId: "n1" }],
      ["health", { ok: true }],
      ["heartbeat", { status: "ok" }],
      ["skills.changed", {}],
      ["task.suggestion", { id: "t1" }],
      ["session.approval", { id: "sa1" }],
      ["gateway.suspension", { suspended: true }],
    ];
    for (const [event, payload, opts] of suppressed) {
      broadcast(event, payload, opts);
    }

    const allowed: Array<[string, unknown]> = [
      ["tick", { ts: 1 }],
      ["chat", { sessionKey: "agent:main:a", runId: "r1", state: "final", message: {} }],
      ["chat", { sessionKey: "agent:main:a", runId: "r2", state: "error", errorMessage: "boom" }],
      ["chat", { sessionKey: "agent:main:a", runId: "r3", state: "aborted" }],
      ["question.requested", { id: "q1" }],
      ["question.resolved", { id: "q1" }],
      ["exec.approval.requested", { id: "ea1" }],
      ["exec.approval.resolved", { id: "ea1" }],
      ["plugin.approval.requested", { id: "pa1" }],
      ["plugin.approval.resolved", { id: "pa1" }],
      ["openclaw.approval.requested", { id: "oa1" }],
      ["openclaw.approval.resolved", { id: "oa1" }],
      ["device.pair.requested", { requestId: "dp1" }],
      ["device.pair.resolved", { requestId: "dp1" }],
      ["node.pair.requested", { requestId: "np1" }],
      ["node.pair.resolved", { requestId: "np1" }],
      ["shutdown", { reason: "restart" }],
    ];
    for (const [event, payload] of allowed) {
      broadcast(event, payload);
    }

    // Quiet peer saw initial presence (seq 1) + only the 17 allowlisted events with strictly contiguous seq.
    expect(quietPeer.frames.map((f) => f.event)).toEqual([
      "presence",
      ...allowed.map(([event]) => event),
    ]);
    expect(quietPeer.frames.map((f) => f.seq)).toEqual(
      Array.from({ length: allowed.length + 1 }, (_, i) => i + 1),
    );
    // Presence baseline stayed at v1 while quiet skipped v2.
    expect(quietPeer.client.presenceSnapshot?.version).toBe(1);

    // Normal peer received initial presence + every suppressed + every allowed event.
    expect(normalPeer.frames.map((f) => f.event)).toEqual([
      "presence",
      ...suppressed.map(([event]) => event),
      ...allowed.map(([event]) => event),
    ]);
    expect(normalPeer.client.presenceSnapshot?.version).toBe(2);

    // Waking restores immediate delivery with contiguous seq and updates presence from v1 -> v3.
    quietPeer.client.quiet = false;
    broadcast("session.tool", {
      sessionKey: "agent:main:a",
      runId: "r4",
      stream: "tool",
      data: {},
    });
    broadcast("chat", { sessionKey: "agent:main:a", runId: "r4", state: "delta", deltaText: "ok" });
    broadcast("presence", { presence: [] }, { stateVersion: { presence: 3 } });

    expect(quietPeer.frames.slice(-3).map((f) => [f.event, f.seq])).toEqual([
      ["session.tool", allowed.length + 2],
      ["chat", allowed.length + 3],
      ["presence", allowed.length + 4],
    ]);
    expect(quietPeer.client.presenceSnapshot?.version).toBe(3);
  });

  it("never bypasses normal scope checks for allowlisted events on a quiet socket", () => {
    const readOnlyQuiet = createBroadcastPeer("read-only-quiet", true, {
      scopes: ["operator.read"],
    });
    readOnlyQuiet.client.quiet = true;
    const { broadcast } = broadcastFor([readOnlyQuiet]);

    broadcast("exec.approval.requested", { id: "ea1" });
    broadcast("openclaw.approval.requested", { id: "oa1" });
    broadcast("device.pair.requested", { requestId: "dp1" });
    broadcast("tick", { ts: 42 });

    expect(readOnlyQuiet.frames.map((f) => f.event)).toEqual(["tick"]);
  });

  it("suppresses pre-sleep narration timer flush without deduplicating the same digest after wake", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const key = "agent:main:narrated";
    const peer = createBroadcastPeer<{ text?: string }>("narrated-quiet", true, {
      caps: [GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS],
    });
    const subscribers = createSessionMessageSubscriberRegistry();
    subscribers.subscribe("narrated-quiet", key, { mode: "narration" });
    const { broadcast } = broadcastFor([peer], {
      sessionMessageSubscribers: subscribers,
      canReceiveSessionEvent: () => true,
    });
    const delta = (text: string) => ({
      sessionKey: key,
      runId: "run-1",
      state: "delta",
      deltaText: text,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });

    // First narration flushes immediately at t=0.
    broadcast("chat", delta("step 1"));
    expect(peer.frames.map((f) => [f.event, f.payload.text])).toEqual([
      ["session.narration", "step 1"],
    ]);

    // Second narration schedules a deferred timer; socket enters quiet mode before it fires.
    vi.advanceTimersByTime(100);
    broadcast("chat", delta("step 2"));
    peer.client.quiet = true;
    vi.advanceTimersByTime(5_000);
    expect(peer.frames).toHaveLength(1);

    // After waking, the same unheard "step 2" digest must not be falsely deduplicated.
    peer.client.quiet = false;
    broadcast("chat", delta("step 2"));
    expect(peer.frames.map((f) => [f.event, f.payload.text])).toEqual([
      ["session.narration", "step 1"],
      ["session.narration", "step 2"],
    ]);
  });

  it("handles sessions.events.quiet validation, mutation, unavailable client, and scope checks", async () => {
    const context = { getRuntimeConfig: () => ({}) } as unknown as GatewayRequestContext;
    const call = async (
      params: unknown,
      client: ReturnType<typeof createBroadcastPeer>["client"] | null,
    ) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: "q-req", method: "sessions.events.quiet", params },
        client,
        context,
        isWebchatConnect: () => false,
        respond,
      });
      return respond.mock.calls[0] as [boolean, unknown, { code?: string; message?: string }?];
    };

    const peer = createBroadcastPeer("op-1", true, { scopes: ["operator.read"] });
    expect(await call({ quiet: true }, peer.client)).toEqual([true, { quiet: true }, undefined]);
    expect(peer.client.quiet).toBe(true);

    // Malformed payloads must fail with INVALID_REQUEST and leave quiet unchanged.
    for (const bad of [{}, { quiet: "true" }, { quiet: false, extra: 1 }, null]) {
      const [ok, payload, err] = await call(bad, peer.client);
      expect(ok).toBe(false);
      expect(payload).toBeUndefined();
      expect(err?.code).toBe("INVALID_REQUEST");
      expect(peer.client.quiet).toBe(true);
    }

    expect(await call({ quiet: false }, peer.client)).toEqual([true, { quiet: false }, undefined]);
    expect(peer.client.quiet).toBe(false);

    // Missing connection id / null client fails with UNAVAILABLE.
    const [okNull, , errNull] = await call({ quiet: true }, null);
    expect(okNull).toBe(false);
    expect(errNull?.code).toBe("UNAVAILABLE");

    // Caller lacking operator.read scope is refused without mutating quiet.
    const pairingOnly = createBroadcastPeer("pair-only", true, {
      role: "operator",
      scopes: ["operator.pairing"],
    });
    const [okScope, , errScope] = await call({ quiet: true }, pairingOnly.client);
    expect(okScope).toBe(false);
    expect(errScope?.code).toBe("FORBIDDEN");
    expect(pairingOnly.client.quiet).toBeUndefined();
  });
});
