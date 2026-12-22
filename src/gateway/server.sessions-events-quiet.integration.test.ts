import { expect, test } from "vitest";
import { installAuthorityProofKernel } from "./server.agent-runtime-authority-proof.test-support.js";
import { onceMessage, rpcReq } from "./test-helpers.js";

const fixture = installAuthorityProofKernel();

test("sessions.events.quiet filters only the quiet operator socket, keeps contiguous seq, rejects bad input/scopes, and resets on reconnect", async () => {
  const { ws: quietWs } = await fixture.harness().openClient({
    scopes: ["operator.read", "operator.write", "operator.approvals", "operator.pairing"],
  });
  const { ws: normalWs } = await fixture.harness().openClient({
    scopes: ["operator.read", "operator.write", "operator.approvals", "operator.pairing"],
  });
  const { ws: noReadWs } = await fixture.harness().openClient({
    scopes: ["operator.pairing"],
  });
  const context = fixture.kernel().gatewayRequestContext;

  const collect = (ws: typeof quietWs) => {
    const frames: Array<{ event: string; seq?: number; payload?: Record<string, unknown> }> = [];
    const onMessage = (raw: unknown) => {
      const parsed = JSON.parse(String(raw));
      if (parsed?.type === "event") {
        frames.push(parsed);
      }
    };
    ws.on("message", onMessage);
    return {
      frames,
      stop: () => ws.off("message", onMessage),
    };
  };

  // Caller without operator.read is refused.
  expect(await rpcReq(noReadWs, "sessions.events.quiet", { quiet: true })).toMatchObject({
    ok: false,
    error: { code: "FORBIDDEN" },
  });

  const key = "agent:main:quiet-integration";
  expect(await rpcReq(normalWs, "sessions.create", { key, visibility: "shared" })).toMatchObject({
    ok: true,
  });
  for (const ws of [quietWs, normalWs]) {
    expect(await rpcReq(ws, "sessions.subscribe", {})).toMatchObject({ ok: true });
    expect(await rpcReq(ws, "sessions.messages.subscribe", { key })).toMatchObject({ ok: true });
  }

  // Enable quiet mode only on quietWs.
  expect(await rpcReq(quietWs, "sessions.events.quiet", { quiet: true })).toMatchObject({
    ok: true,
    payload: { quiet: true },
  });

  // Malformed payloads are rejected without flipping quiet off.
  for (const bad of [{}, { quiet: "false" }, { quiet: false, extra: true }]) {
    expect(await rpcReq(quietWs, "sessions.events.quiet", bad)).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
  }

  const quietLog = collect(quietWs);
  const normalLog = collect(normalWs);

  const terminalMarker = onceMessage(
    quietWs,
    (frame) => frame.event === "chat" && frame.payload?.runId === "quiet-wire-final",
  );
  const normalMarker = onceMessage(
    normalWs,
    (frame) => frame.event === "chat" && frame.payload?.runId === "quiet-wire-final",
  );

  // Session changes are published asynchronously and can trail the terminal chat frame.
  const normalSessionChange = onceMessage(normalWs, (frame) => frame.event === "sessions.changed");

  // Suppressed chatter (including a real sessions.changed from sessions.patch) + allowed notifications.
  expect(
    await rpcReq(normalWs, "sessions.patch", { key, label: "quiet-mode-label" }),
  ).toMatchObject({ ok: true });
  context.broadcast("chat", {
    sessionKey: key,
    runId: "quiet-wire-delta",
    state: "delta",
    deltaText: "chatter",
  });
  context.broadcast("session.tool", {
    sessionKey: key,
    runId: "quiet-wire-delta",
    stream: "tool",
    data: { name: "exec" },
  });
  context.broadcast("health", { ok: true });
  context.broadcast("tick", { ts: 12345 });
  context.broadcast("openclaw.approval.requested", { id: "oa-req-1" });
  context.broadcast("openclaw.approval.resolved", { id: "oa-req-1", decision: "allow-once" });
  context.broadcast("chat", {
    sessionKey: key,
    runId: "quiet-wire-final",
    state: "final",
    message: { role: "assistant", content: "done" },
  });

  await Promise.all([terminalMarker, normalMarker, normalSessionChange]);
  quietLog.stop();
  normalLog.stop();

  const quietEvents = quietLog.frames.filter(
    (f) => f.event !== "presence" && !(f.event === "tick" && f.payload?.ts !== 12345),
  );
  expect(quietEvents.map((f) => f.event)).toEqual([
    "tick",
    "openclaw.approval.requested",
    "openclaw.approval.resolved",
    "chat",
  ]);
  // Every delivered frame on quietWs has strictly contiguous sequence numbers (no synthetic gaps).
  for (let i = 1; i < quietLog.frames.length; i += 1) {
    expect(quietLog.frames[i]!.seq).toBe((quietLog.frames[i - 1]!.seq ?? 0) + 1);
  }
  // Normal peer received the suppressed chatter too.
  expect(normalLog.frames.map((f) => f.event)).toEqual(
    expect.arrayContaining([
      "sessions.changed",
      "chat",
      "session.tool",
      "health",
      "tick",
      "openclaw.approval.requested",
      "openclaw.approval.resolved",
    ]),
  );
  expect(
    normalLog.frames.some((f) => f.event === "chat" && f.payload?.runId === "quiet-wire-delta"),
  ).toBe(true);

  // Closing and reconnecting forgets quiet mode immediately (default quiet=false before any RPC).
  quietWs.close();
  const { ws: reconnectedWs } = await fixture.harness().openClient({
    scopes: ["operator.read"],
  });
  const gotDeltaAfterReconnect = onceMessage(
    reconnectedWs,
    (frame) => frame.event === "chat" && frame.payload?.runId === "after-reconnect-delta",
  );
  context.broadcast("chat", {
    sessionKey: "agent:main:main",
    runId: "after-reconnect-delta",
    state: "delta",
    deltaText: "awake",
  });
  await expect(gotDeltaAfterReconnect).resolves.toMatchObject({
    event: "chat",
    payload: { runId: "after-reconnect-delta", state: "delta" },
  });
});
