// FORK: GitHub Copilot image generation & editing runtime (/v1/images/generations & /edits)
import path from "node:path";
import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  inlineOpenAiCompatibleImageUrls,
  parseOpenAiCompatibleImageResponse,
  resolveInlineImageJsonResponseMaxBytes,
  type ImageGenerationRequest,
  type ImageGenerationResult,
} from "openclaw/plugin-sdk/image-generation";
import { resolveGeneratedImageDownloadMaxBytes } from "openclaw/plugin-sdk/media-generation-runtime";
import { extensionForMime } from "openclaw/plugin-sdk/media-mime";
import { resolveIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import {
  assertOkOrThrowHttpError,
  createProviderOperationDeadline,
  postJsonRequest,
  postMultipartRequest,
  readProviderJsonResponse,
  resolveProviderHttpRequestConfig,
  resolveProviderOperationTimeoutMs,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import { filterStringRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveFirstGithubToken } from "./auth.js";
import { resolveGithubCopilotDomain } from "./domain.js";
import {
  COPILOT_DEFAULT_IMAGE_MODEL,
  COPILOT_IMAGE_BACKGROUNDS,
  COPILOT_IMAGE_MAX_COUNT,
  COPILOT_IMAGE_MAX_INPUT_IMAGES,
  COPILOT_IMAGE_MODELS,
  COPILOT_IMAGE_OUTPUT_FORMATS,
  COPILOT_IMAGE_QUALITIES,
} from "./image-generation-provider.js";
import { PROVIDER_ID } from "./models.js";
import { resolveCopilotRuntimeAuth } from "./runtime-auth.js";
import { buildCopilotRuntimeHeaders } from "./runtime-identity.js";

const DEFAULT_OUTPUT_MIME = "image/png";
const DEFAULT_SIZE = "1024x1024";
const DEFAULT_TIMEOUT_MS = 180_000;

export function isValidCopilotFlareImageSize(size: string | undefined): boolean {
  if (size === "auto") {
    return true;
  }
  const dimensions = /^(\d+)x(\d+)$/.exec(size ?? "");
  if (!dimensions) {
    return false;
  }
  const width = Number(dimensions[1]);
  const height = Number(dimensions[2]);
  const pixels = width * height;
  return (
    width > 0 &&
    height > 0 &&
    width % 16 === 0 &&
    height % 16 === 0 &&
    Math.max(width, height) <= 3840 &&
    pixels >= 655_360 &&
    pixels <= 8_294_400 &&
    width <= height * 3 &&
    height <= width * 3
  );
}

function inferUploadFileName(params: {
  fileName?: string;
  mimeType: string;
  index: number;
}): string {
  const trimmed = params.fileName?.trim();
  if (trimmed) {
    return path.basename(trimmed);
  }
  return "input-" + String(params.index + 1) + (extensionForMime(params.mimeType) || ".png");
}

function resolveOutputMime(outputFormat: string | undefined): string {
  if (outputFormat === "jpeg") {
    return "image/jpeg";
  }
  if (outputFormat === "webp") {
    return "image/webp";
  }
  return DEFAULT_OUTPUT_MIME;
}

export async function isGithubCopilotImageConfiguredAsync(params: {
  cfg?: OpenClawConfig;
  agentDir?: string;
}): Promise<boolean> {
  try {
    const token = await resolveFirstGithubToken({
      agentDir: params.agentDir,
      config: params.cfg,
      env: process.env,
    });
    return Boolean(token.githubToken);
  } catch {
    return false;
  }
}

export async function generateGithubCopilotImage(
  req: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  req.signal?.throwIfAborted();
  const model = req.model?.trim() || COPILOT_DEFAULT_IMAGE_MODEL;
  if (!COPILOT_IMAGE_MODELS.some((candidate) => candidate === model)) {
    throw new Error("Unsupported GitHub Copilot image model: " + model);
  }
  const inputImages = req.inputImages ?? [];
  if (inputImages.length > COPILOT_IMAGE_MAX_INPUT_IMAGES) {
    throw new Error(
      "GitHub Copilot image edit supports at most " +
        String(COPILOT_IMAGE_MAX_INPUT_IMAGES) +
        " input images",
    );
  }
  const size = req.size?.trim() || DEFAULT_SIZE;
  if (!isValidCopilotFlareImageSize(size)) {
    throw new Error(
      'Invalid size "' +
        size +
        '" for ' +
        model +
        ': must be "auto" or WxH multiples of 16 (max 3840, area 655360..8294400, aspect <= 3:1)',
    );
  }
  const outputFormat = req.outputFormat?.trim();
  if (
    outputFormat !== undefined &&
    !COPILOT_IMAGE_OUTPUT_FORMATS.some((candidate) => candidate === outputFormat)
  ) {
    throw new Error('Unsupported output format "' + outputFormat + '" for ' + model);
  }
  const quality = req.quality?.trim();
  if (
    quality !== undefined &&
    !COPILOT_IMAGE_QUALITIES.some((candidate) => candidate === quality)
  ) {
    throw new Error('Unsupported quality "' + quality + '" for ' + model);
  }
  const background = req.background?.trim() ?? req.providerOptions?.openai?.background;
  if (
    background !== undefined &&
    !COPILOT_IMAGE_BACKGROUNDS.some((candidate) => candidate === background)
  ) {
    throw new Error('Unsupported background "' + background + '" for ' + model);
  }
  if (background === "transparent" && outputFormat === "jpeg") {
    throw new Error("Transparent background is not compatible with JPEG output format");
  }
  const count = resolveIntegerOption(req.count, 1, {
    min: 1,
    max: COPILOT_IMAGE_MAX_COUNT,
  });

  const tokenInfo = await resolveFirstGithubToken({
    agentDir: req.agentDir,
    config: req.cfg,
    env: process.env,
  });
  if (!tokenInfo.githubToken) {
    throw new Error("GitHub Copilot token missing for image generation");
  }
  const githubDomain = resolveGithubCopilotDomain({
    env: process.env,
    explicit: tokenInfo.githubDomain,
    config: req.cfg,
  });
  // Security: always authenticate and route strictly to the verified Copilot runtime origin,
  // never forwarding Copilot credentials to an arbitrary configured baseUrl override.
  const runtimeAuth = await resolveCopilotRuntimeAuth({
    githubToken: tokenInfo.githubToken,
    env: process.env,
    githubDomain,
  });
  const providerConfig = req.cfg?.models?.providers?.[PROVIDER_ID];
  const copilotHeaders = buildCopilotRuntimeHeaders({
    config: req.cfg,
    headers: filterStringRecord(providerConfig?.headers),
  });
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: runtimeAuth.baseUrl,
      defaultBaseUrl: runtimeAuth.baseUrl,
      headers: new Headers(copilotHeaders),
      request: sanitizeConfiguredModelProviderRequest(providerConfig?.request),
      defaultHeaders: { Authorization: "Bearer " + runtimeAuth.apiKey },
      provider: PROVIDER_ID,
      capability: "image",
      transport: "http",
    });

  const isEdit = inputImages.length > 0;
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const operation = isEdit ? "GitHub Copilot image edit" : "GitHub Copilot image generation";
  const deadline = createProviderOperationDeadline({ timeoutMs, label: operation });
  const url = baseUrl.replace(/\/+$/, "") + "/v1/images/" + (isEdit ? "edits" : "generations");
  const body: Record<string, unknown> = {
    model,
    prompt: req.prompt,
    n: count,
    size,
    ...(quality ? { quality } : {}),
    ...(outputFormat ? { output_format: outputFormat } : {}),
    ...(background ? { background } : {}),
  };
  const requestOptions = {
    url,
    headers: new Headers(headers),
    timeoutMs,
    signal: req.signal,
    fetchFn: fetch,
    allowPrivateNetwork,
    ssrfPolicy: req.ssrfPolicy,
    dispatcherPolicy,
  };
  const { response, release } = isEdit
    ? await (() => {
        const form = new FormData();
        for (const [key, value] of Object.entries(body)) {
          form.set(key, String(value));
        }
        for (const [index, image] of inputImages.entries()) {
          const mimeType = image.mimeType?.trim() || DEFAULT_OUTPUT_MIME;
          form.append(
            "image[]",
            new Blob([bufferToBlobPart(image.buffer)], { type: mimeType }),
            inferUploadFileName({ fileName: image.fileName, mimeType, index }),
          );
        }
        requestOptions.headers.delete("Content-Type");
        return postMultipartRequest({ ...requestOptions, body: form });
      })()
    : await (() => {
        requestOptions.headers.set("Content-Type", "application/json");
        return postJsonRequest({ ...requestOptions, body });
      })();

  const remainingTimeoutMs = () =>
    resolveProviderOperationTimeoutMs({ deadline, defaultTimeoutMs: timeoutMs });
  const maxBytes = resolveGeneratedImageDownloadMaxBytes(req.cfg);
  try {
    await assertOkOrThrowHttpError(response, operation + " failed", {
      bodyTimeoutMs: remainingTimeoutMs,
    });
    const payload = await readProviderJsonResponse<unknown>(
      response,
      "github-copilot.image-generation",
      {
        maxBytes: resolveInlineImageJsonResponseMaxBytes(count, maxBytes),
        timeoutMs: remainingTimeoutMs,
      },
    );
    const defaultMimeType = resolveOutputMime(outputFormat);
    // Never forward Authorization headers when downloading URL-based image results.
    const images = parseOpenAiCompatibleImageResponse(
      await inlineOpenAiCompatibleImageUrls(payload, {
        providerId: PROVIDER_ID,
        label: "GitHub Copilot",
        operation,
        providerUrl: url,
        maxDownloads: count,
        maxBytes,
        timeoutMs: remainingTimeoutMs,
        signal: req.signal,
        allowPrivateNetwork,
        ssrfPolicy: req.ssrfPolicy,
        dispatcherPolicy,
      }),
      {
        defaultMimeType,
        malformedResponseError: operation + " response malformed",
      },
    );
    return {
      images: images.map((image, index) =>
        Object.assign({}, image, {
          fileName: "image-" + String(index + 1) + (extensionForMime(image.mimeType) || ".png"),
        }),
      ),
      model,
      metadata: { size },
    };
  } finally {
    await release();
  }
}
