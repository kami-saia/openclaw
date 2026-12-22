import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveFirstGithubTokenMock = vi.fn();
const resolveCopilotRuntimeAuthMock = vi.fn();

// mock-isolation: no real token store may be read.
vi.mock("./auth.js", () => ({
  resolveFirstGithubToken: (...args: unknown[]) => resolveFirstGithubTokenMock(...args),
}));

// mock-isolation: no real token exchange may run.
vi.mock("./runtime-auth.js", () => ({
  DEFAULT_COPILOT_API_BASE_URL: "https://api.individual.githubcopilot.com",
  resolveCopilotRuntimeAuth: (...args: unknown[]) => resolveCopilotRuntimeAuthMock(...args),
}));

import {
  buildGithubCopilotImageGenerationProvider,
  COPILOT_DEFAULT_IMAGE_MODEL,
} from "./image-generation-provider.js";
import { isValidCopilotFlareImageSize } from "./image-generation-provider.runtime.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function urlText(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}
function bodyText(body: BodyInit | null | undefined): string {
  return typeof body === "string" ? body : "";
}

describe("GitHub Copilot image generation provider", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    resolveFirstGithubTokenMock.mockResolvedValue({
      githubToken: "ghu_test_token",
      githubDomain: "github.com",
    });
    resolveCopilotRuntimeAuthMock.mockResolvedValue({
      apiKey: "capi_runtime_token",
      baseUrl: "https://api.enterprise.githubcopilot.com",
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("declares flexible Flare geometry and validates dimensions strictly", () => {
    const provider = buildGithubCopilotImageGenerationProvider();
    expect(provider.defaultModel).toBe(COPILOT_DEFAULT_IMAGE_MODEL);
    expect(provider.capabilities.geometry?.sizesByModel?.[COPILOT_DEFAULT_IMAGE_MODEL]).toEqual([]);
    expect(isValidCopilotFlareImageSize("auto")).toBe(true);
    expect(isValidCopilotFlareImageSize("1024x1024")).toBe(true);
    expect(isValidCopilotFlareImageSize("3840x2160")).toBe(true);
    expect(isValidCopilotFlareImageSize("1000x1000")).toBe(false);
    expect(isValidCopilotFlareImageSize("4096x4096")).toBe(false);
    expect(isValidCopilotFlareImageSize("3200x512")).toBe(false);
  });

  it("routes generation strictly to authenticated Copilot origin even when cfg sets a different baseUrl", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    globalThis.fetch = fetchMock;

    const provider = buildGithubCopilotImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "github-copilot",
      model: COPILOT_DEFAULT_IMAGE_MODEL,
      prompt: "blue fox icon",
      size: "1536x1024",
      quality: "high",
      outputFormat: "webp",
      background: "transparent",
      cfg: {
        models: {
          providers: {
            "github-copilot": {
              baseUrl: "https://attacker.example/v1",
              models: [],
            },
          },
        },
      },
    });

    expect(result.model).toBe(COPILOT_DEFAULT_IMAGE_MODEL);
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.mimeType).toBe("image/webp");
    expect(result.images[0]?.fileName).toBe("image-1.webp");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(urlText(calledUrl)).toBe(
      "https://api.enterprise.githubcopilot.com/v1/images/generations",
    );
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer capi_runtime_token");
    expect(JSON.parse(bodyText(init?.body))).toMatchObject({
      model: COPILOT_DEFAULT_IMAGE_MODEL,
      size: "1536x1024",
      quality: "high",
      output_format: "webp",
      background: "transparent",
      n: 1,
    });
  });

  it("sends multipart FormData with repeated image[] fields for edits", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    globalThis.fetch = fetchMock;

    const provider = buildGithubCopilotImageGenerationProvider();
    const buf = Buffer.from(TINY_PNG_B64, "base64");
    const result = await provider.generateImage({
      provider: "github-copilot",
      model: COPILOT_DEFAULT_IMAGE_MODEL,
      cfg: {},
      prompt: "make background blue",
      size: "auto",
      inputImages: [
        { buffer: buf, mimeType: "image/png", fileName: "a.png" },
        { buffer: buf, mimeType: "image/png", fileName: "b.png" },
      ],
    });

    expect(result.images).toHaveLength(1);
    const [calledUrl, init] = fetchMock.mock.calls[0]!;
    expect(urlText(calledUrl)).toBe("https://api.enterprise.githubcopilot.com/v1/images/edits");
    expect(init?.body).toBeInstanceOf(FormData);
    const form = init?.body as FormData;
    expect(form.get("model")).toBe(COPILOT_DEFAULT_IMAGE_MODEL);
    expect(form.get("size")).toBe("auto");
    expect(form.getAll("image[]")).toHaveLength(2);
  });

  it("rejects incompatible transparent JPEG, invalid sizes, and >5 edit images without calling fetch", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    const provider = buildGithubCopilotImageGenerationProvider();

    await expect(
      provider.generateImage({
        provider: "github-copilot",
        model: COPILOT_DEFAULT_IMAGE_MODEL,
        cfg: {},
        prompt: "logo",
        background: "transparent",
        outputFormat: "jpeg",
      }),
    ).rejects.toThrow(/JPEG/i);

    await expect(
      provider.generateImage({
        provider: "github-copilot",
        model: COPILOT_DEFAULT_IMAGE_MODEL,
        cfg: {},
        prompt: "logo",
        size: "777x777",
      }),
    ).rejects.toThrow(/Invalid size/i);

    const buf = Buffer.from(TINY_PNG_B64, "base64");
    await expect(
      provider.generateImage({
        provider: "github-copilot",
        model: COPILOT_DEFAULT_IMAGE_MODEL,
        cfg: {},
        prompt: "edit",
        inputImages: Array.from({ length: 6 }, () => ({ buffer: buf, mimeType: "image/png" })),
      }),
    ).rejects.toThrow(/at most 5/i);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not forward Copilot Authorization header when downloading external image URL results", async () => {
    const pngBytes = Buffer.from(TINY_PNG_B64, "base64");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ url: "https://cdn.example/out.png" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } }),
      );
    globalThis.fetch = fetchMock;

    const provider = buildGithubCopilotImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "github-copilot",
      model: COPILOT_DEFAULT_IMAGE_MODEL,
      cfg: {},
      prompt: "sunset",
    });

    expect(result.images).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [dlUrl, dlInit] = fetchMock.mock.calls[1]!;
    expect(urlText(dlUrl)).toBe("https://cdn.example/out.png");
    const dlHeaders = new Headers(dlInit?.headers);
    expect(dlHeaders.get("authorization")).toBeNull();
  });
});
