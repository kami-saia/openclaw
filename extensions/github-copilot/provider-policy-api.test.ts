// Github Copilot tests cover provider policy api plugin behavior.
import { describe, expect, it } from "vitest";
import { isResponseModelEquivalent, resolveThinkingProfile } from "./provider-policy-api.js";

describe("github-copilot provider-policy-api", () => {
  it.each([
    ["claude-opus-5.5", "claude-opus-5-5", true],
    ["claude-opus-5.5", "claude-opus-5.5", true],
    ["gpt-5.4.1", "gpt-5-4-1", true],
    ["claude-opus-5.5", "claude-sonnet-5-5", false],
    ["claude-opus-5.5", "claude-opus-5-6", false],
    ["claude-opus-5.5", "claude-opus-55", false],
  ])("treats %s vs %s as equivalent=%s", (requestedModelId, responseModelId, expected) => {
    expect(
      isResponseModelEquivalent({ provider: "github-copilot", requestedModelId, responseModelId }),
    ).toBe(expected);
  });

  it("leaves other providers and empty responses undecided", () => {
    expect(
      isResponseModelEquivalent({
        provider: "openai",
        requestedModelId: "gpt-5.5",
        responseModelId: "gpt-5-5",
      }),
    ).toBeUndefined();
    expect(
      isResponseModelEquivalent({
        provider: "github-copilot",
        requestedModelId: "claude-opus-5.5",
        responseModelId: " ",
      }),
    ).toBeUndefined();
  });

  it.each([{ supportsReasoningEffort: false, supportedReasoningEfforts: ["xhigh", "max"] }])(
    "honors explicit catalog limits before static GPT metadata: %j",
    (compat) => {
      expect(
        resolveThinkingProfile({
          provider: "github-copilot",
          modelId: "gpt-5.6-luna",
          compat,
        })?.levels.map(({ id }) => id),
      ).toEqual(["off", "minimal", "low", "medium", "high"]);
    },
  );

  it("returns null for non-GitHub Copilot providers", () => {
    expect(
      resolveThinkingProfile({
        provider: "openai",
        modelId: "gpt-5.4",
      }),
    ).toBeNull();
  });
});
