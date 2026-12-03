// MCP client lifecycle tests cover transport-agnostic session expiry detection.
import { ProtocolError } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { isMcpSessionExpired, isMcpStdioSessionExpired } from "./mcp-client-lifecycle.js";
import { OpenClawStdioClientTransport } from "./mcp-stdio-transport.js";

// Construction never spawns; start() does.
const stdio = () => ({
  transport: new OpenClawStdioClientTransport({ command: "agency" }),
  transportType: "stdio" as const,
});
const sessionNotFound = () => ProtocolError.fromError(-32001, "Session not found");

describe("isMcpStdioSessionExpired", () => {
  it("matches a stdio server relaying JSON-RPC -32001 Session not found", () => {
    expect(isMcpStdioSessionExpired(stdio(), sessionNotFound())).toBe(true);
    expect(isMcpSessionExpired(stdio(), sessionNotFound())).toBe(true);
    expect(
      isMcpStdioSessionExpired(stdio(), ProtocolError.fromError(-32001, "MCP session NOT FOUND")),
    ).toBe(true);
  });

  it.each([
    ["another code", ProtocolError.fromError(-32603, "Session not found")],
    ["another -32001 message", ProtocolError.fromError(-32001, "Request timed out")],
    ["a plain error", new Error("Session not found")],
  ])("ignores %s", (_label, error) => {
    expect(isMcpStdioSessionExpired(stdio(), error)).toBe(false);
    expect(isMcpSessionExpired(stdio(), error)).toBe(false);
  });

  it("ignores non-stdio sessions", () => {
    const session = { ...stdio(), transportType: "streamable-http" as const };
    expect(isMcpStdioSessionExpired(session, sessionNotFound())).toBe(false);
    expect(
      isMcpStdioSessionExpired(
        { transport: {} as never, transportType: "stdio" },
        sessionNotFound(),
      ),
    ).toBe(false);
  });
});
