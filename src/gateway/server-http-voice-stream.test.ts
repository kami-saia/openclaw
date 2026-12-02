// FORK: voice-stream route wiring via the hooks dispatcher wrapper.
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withVoiceStreamRoute } from "./server-http-voice-stream.js";
import { createVoiceStreamRequest } from "./voice-stream-http.js";

function fakeResponse() {
  const res = {
    statusCode: 0,
    body: "",
    writeHead: vi.fn((status: number) => {
      res.statusCode = status;
      return res;
    }),
    end: vi.fn((chunk?: string) => {
      res.body += chunk ?? "";
      return res;
    }),
  };
  return res;
}

function request(url: string, method = "GET") {
  return { url, method, headers: {} } as unknown as IncomingMessage;
}

describe("withVoiceStreamRoute", () => {
  it("delegates non-voice paths to the hooks dispatcher untouched", async () => {
    const hooks = vi.fn(async () => true);
    const getConfig = vi.fn(() => ({}) as OpenClawConfig);
    const handler = withVoiceStreamRoute(hooks, getConfig);
    const req = request("/hooks/agent");
    const res = fakeResponse() as unknown as ServerResponse;

    await expect(handler(req, res)).resolves.toBe(true);
    expect(hooks).toHaveBeenCalledWith(req, res);
    expect(getConfig).not.toHaveBeenCalled();
  });

  it("claims voice-stream paths before hooks and answers unknown ids with 404", async () => {
    const hooks = vi.fn(async () => false);
    const handler = withVoiceStreamRoute(hooks, () => ({}) as OpenClawConfig);
    const res = fakeResponse();

    await expect(
      handler(request("/__openclaw__/voice-stream/missing"), res as unknown as ServerResponse),
    ).resolves.toBe(true);
    expect(hooks).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
  });

  it("resolves a registered stream id and reads config lazily per request", async () => {
    const hooks = vi.fn(async () => false);
    const getConfig = vi.fn(() => undefined as unknown as OpenClawConfig);
    const handler = withVoiceStreamRoute(hooks, getConfig);
    const created = createVoiceStreamRequest({ text: "hi" });
    expect(created).not.toBeNull();
    const res = fakeResponse();

    await expect(handler(request(created!.path), res as unknown as ServerResponse)).resolves.toBe(
      true,
    );
    expect(hooks).not.toHaveBeenCalled();
    expect(getConfig).toHaveBeenCalledTimes(1);
    // Missing config is the 503 branch, proving the id resolved past the 404 gate.
    expect(res.statusCode).toBe(503);
  });

  it("leaves non-GET voice paths to the remaining pipeline", async () => {
    const hooks = vi.fn(async () => false);
    const handler = withVoiceStreamRoute(hooks, () => ({}) as OpenClawConfig);
    const res = fakeResponse();

    await expect(
      handler(request("/__openclaw__/voice-stream/x", "POST"), res as unknown as ServerResponse),
    ).resolves.toBe(false);
    expect(res.writeHead).not.toHaveBeenCalled();
  });
});
