import { describe, expect, it, vi } from "vitest";
import { createTranscriptDisplaySource } from "../sessions/transcript-display-position.js";
import { readChatHistoryPageKernel } from "./chat-history-page-kernel.js";
import type { SessionTranscriptPageReader } from "./session-transcript-read.types.js";

function toolMsg(id: string, seq: number, size = 120) {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "exec",
    content: [{ type: "text", text: "x".repeat(size) }],
    __openclaw: { id, seq },
  };
}

function baseParams(maxHistoryBytes: number) {
  return {
    entry: undefined,
    provider: undefined,
    offset: undefined,
    sessionId: "s-scan",
    storePath: "/tmp/store",
    sessionAgentId: "main",
    canonicalKey: "agent:main:main",
    max: 4,
    maxHistoryBytes,
    effectiveMaxChars: 4_000,
    messageId: "m-anchor",
    pageCursor: {
      sessionId: "s-scan",
      messageId: "m-anchor",
      source: createTranscriptDisplaySource(["s-scan:active"]),
      direction: "older" as const,
    },
    textOnly: true,
  };
}

describe("readChatHistoryPageKernel textOnly older-cursor edge invariants", () => {
  it("progresses raw oldestMessageId when byte budget exhausts with zero visible rows", async () => {
    const readAround = vi
      .fn()
      // First chunk before m-anchor (seq 20): returns seq 16..19 + anchor 20
      .mockResolvedValueOnce({
        found: true,
        offset: 10,
        displaySource: "s-scan:active",
        readWindow: { generation: 1 },
        hasOverreadContext: false,
        messages: [
          toolMsg("t16", 16, 400),
          toolMsg("t17", 17, 400),
          toolMsg("t18", 18, 400),
          toolMsg("t19", 19, 400),
          toolMsg("m-anchor", 20, 10),
        ],
      })
      // Second chunk before t16: returns seq 10..15 + anchor t16 (~2400B > maxHistoryBytes=1000)
      .mockResolvedValueOnce({
        found: true,
        offset: 4,
        displaySource: "s-scan:active",
        readWindow: { generation: 1 },
        hasOverreadContext: false,
        messages: [
          toolMsg("t10", 10, 400),
          toolMsg("t11", 11, 400),
          toolMsg("t12", 12, 400),
          toolMsg("t13", 13, 400),
          toolMsg("t14", 14, 400),
          toolMsg("t15", 15, 400),
          toolMsg("t16", 16, 400),
        ],
      });

    const page = await readChatHistoryPageKernel(baseParams(1_000), {
      readers: {
        readSessionMessagesAroundIdWithStatsAsync: readAround,
      } as unknown as SessionTranscriptPageReader,
      deferProfileDisplay: true,
    });

    expect(readAround).toHaveBeenCalledTimes(2);
    expect(page.windowReset).toBeUndefined();
    expect(page.messages).toEqual([]);
    // Cursor progresses past all consumed hidden rows to t10 (seq 10 > 1 -> hasOlder: true).
    expect(page.anchor).toMatchObject({
      hasOlder: true,
      hasNewer: true,
      oldestMessageId: "t10",
      newestMessageId: "t19",
    });
  });

  it("returns windowReset when a same-source rewrite occurs between older scan chunks", async () => {
    const readAround = vi
      .fn()
      .mockResolvedValueOnce({
        found: true,
        offset: 10,
        displaySource: "s-scan:active",
        readWindow: { generation: 1 },
        hasOverreadContext: false,
        messages: [toolMsg("t18", 18, 50), toolMsg("t19", 19, 50), toolMsg("m-anchor", 20, 10)],
      })
      .mockResolvedValueOnce({
        found: true,
        windowReset: true,
        offset: 0,
        displaySource: "s-scan:active",
        readWindow: { generation: 2 },
        hasOverreadContext: false,
        messages: [],
      });

    const page = await readChatHistoryPageKernel(baseParams(64_000), {
      readers: {
        readSessionMessagesAroundIdWithStatsAsync: readAround,
      } as unknown as SessionTranscriptPageReader,
      deferProfileDisplay: true,
    });

    expect(readAround).toHaveBeenCalledTimes(2);
    expect(page).toEqual({ messages: [], windowReset: true });
  });
});
