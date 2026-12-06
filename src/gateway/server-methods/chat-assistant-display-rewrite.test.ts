import { describe, expect, it } from "vitest";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { buildAssistantDisplayRewrite } from "./chat-assistant-display-rewrite.js";

type Block = { type: string; text?: string; [key: string]: unknown };

const HEAD = "Para one.\n\n- a\n- b\n\nGrid below:\n";
const TAIL = "- tail one\n- tail two\n\nDone.";
const PATH = "/tmp/openclaw-test/grid.png";

function rewrite(display: Block[], opts: { usage?: string; authored?: string } = {}): string[] {
  const message = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "t" },
      { type: "text", text: opts.authored ?? `${HEAD}MEDIA:${PATH}\n${TAIL}` },
    ],
    __openclaw: { runId: "r" },
  };
  const image = display.find((block) => block.type === "image");
  const out = buildAssistantDisplayRewrite({
    message,
    displayContent: display as never,
    mediaBySource: new Map([[normalizeMediaReferenceForComparison(PATH), [image as never]]]),
    managedMediaUrls: [PATH],
    retainOriginalText: true,
    responseUsageLine: opts.usage,
  });
  return (out.openclawDisplayContent as Block[]).map((block) =>
    block.type === "text" ? `text:${String(block.text).trim()}` : block.type,
  );
}

describe("buildAssistantDisplayRewrite media segments", () => {
  const image = { type: "image", url: "/api/x", mimeType: "image/png" };
  const expected = ["thinking", `text:${HEAD.trim()}`, "image", `text:${TAIL}`];

  it("does not repeat a post-media tail delivered as its own payload", () => {
    expect(rewrite([image, { type: "text", text: TAIL }])).toEqual(expected);
  });

  it("does not repeat either side when both payloads are delivered", () => {
    expect(
      rewrite([{ type: "text", text: HEAD.trimEnd() }, image, { type: "text", text: TAIL }]),
    ).toEqual(expected);
  });

  it("keeps one copy when the delivery joined the caption", () => {
    expect(rewrite([{ type: "text", text: HEAD + TAIL }, image])).toEqual(expected);
  });

  it("does not repeat a tail delivered with the usage footer", () => {
    const usage = "Usage: 10 in / 5 out";
    const out = rewrite([image, { type: "text", text: `${TAIL}\n${usage}` }], { usage });
    expect(out.filter((entry) => entry.includes("tail one"))).toHaveLength(1);
    expect(out.join("\n")).toContain(usage);
    expect(out.slice(0, 3)).toEqual(expected.slice(0, 3));
  });

  it("consumes one payload per repeated segment", () => {
    const authored = `Done.\nMEDIA:${PATH}\nDone.`;
    expect(
      rewrite([{ type: "text", text: "Done." }, image, { type: "text", text: "Done." }], {
        authored,
      }),
    ).toEqual(["thinking", "text:Done.", "image", "text:Done."]);
  });

  it("does not repeat segments split across two media", () => {
    const second = "/tmp/openclaw-test/second.png";
    const image2 = { type: "image", url: "/api/y", mimeType: "image/png" };
    const message = {
      role: "assistant",
      content: [{ type: "text", text: `A\nMEDIA:${PATH}\nB\nMEDIA:${second}\nC` }],
      __openclaw: { runId: "r" },
    };
    const out = buildAssistantDisplayRewrite({
      message,
      displayContent: [
        { type: "text", text: "A" },
        image,
        { type: "text", text: "B" },
        image2,
        { type: "text", text: "C" },
      ] as never,
      mediaBySource: new Map([
        [normalizeMediaReferenceForComparison(PATH), [image as never]],
        [normalizeMediaReferenceForComparison(second), [image2 as never]],
      ]),
      managedMediaUrls: [PATH, second],
      retainOriginalText: true,
    });
    expect(
      (out.openclawDisplayContent as Block[]).map((block) =>
        block.type === "text" ? `text:${String(block.text).trim()}` : block.type,
      ),
    ).toEqual(["text:A", "image", "text:B", "image", "text:C"]);
  });

  it("keeps a status notice whose text equals a segment", () => {
    const notice = { type: "text", text: TAIL, openclawStatusNotice: true };
    expect(rewrite([image, { type: "text", text: TAIL }, notice])).toEqual([
      ...expected,
      `text:${TAIL}`,
    ]);
  });
});
