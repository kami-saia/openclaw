import {
  buildAnthropicClaudeCodeIdentity,
  buildAnthropicSystemBlocks,
  isAnthropicOAuthApiKey,
} from "@openclaw/ai/internal/anthropic";
import { resolveAnthropicMessagesUrl } from "@openclaw/ai/transports";
import "../../llm/ai-transport-host.js";
import { readResponseBodySnippet } from "../../infra/http-error-body.js";
import type { Model } from "../../llm/types.js";
import {
  postJsonRequest,
  readProviderJsonResponse,
  resolveProviderHttpRequestConfigWithOriginTrust,
} from "../../media-understanding/shared.js";
import { assertProviderAuthAuthority } from "../../plugins/provider-auth-authority.js";
import { normalizeProviderTransportWithPlugin } from "../../plugins/provider-runtime.js";
import { isRecord } from "../../utils.js";
import { normalizeSecretInput } from "../../utils/normalize-secret-input.js";
import { createProviderErrorTextRedactor } from "../provider-http-errors.js";
import { resolveProviderTransportSsrFPolicy } from "../provider-network-policy.js";
import type { ModelProviderRequestTransportOverrides } from "../provider-request-config.types.js";
import { unwrapSecretSentinelsForProviderEgress } from "../provider-secret-egress.js";

const NATIVE_PDF_PROVIDER_FETCH_TIMEOUT_MS = 120_000;
const NATIVE_PDF_ERROR_BODY_MAX_BYTES = 8 * 1024;
const NATIVE_PDF_ERROR_BODY_MAX_CHARS = 400;

type NativePdfProviderRequestConfig = {
  headers?: Record<string, string>;
  request?: ModelProviderRequestTransportOverrides;
};

type NativePdfAnalysisParams = {
  model?: Model;
  apiKey: string;
  modelId: string;
  prompt: string;
  pdfs: Array<{ base64: string }>;
  baseUrl?: string;
  requestConfig?: NativePdfProviderRequestConfig;
  signal?: AbortSignal;
};

type NativePdfJsonRequest = {
  model?: Model;
  provider: string;
  api: string;
  label: string;
  baseUrl?: string;
  defaultBaseUrl: string;
  resolveUrl: (baseUrl: string) => string;
  headers: Record<string, string>;
  body: unknown;
  request?: ModelProviderRequestTransportOverrides;
  defaultAuthHeader: string;
  signal?: AbortSignal;
};

async function postNativePdfJson(params: NativePdfJsonRequest): Promise<Record<string, unknown>> {
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy, trustConfiguredBaseUrlOrigin } =
    resolveProviderHttpRequestConfigWithOriginTrust({
      baseUrl: params.baseUrl,
      defaultBaseUrl: params.defaultBaseUrl,
      defaultHeaders: params.headers,
      request: params.request,
      provider: params.provider,
      api: params.api,
      capability: "other",
      transport: "http",
    });
  headers.set("Content-Type", "application/json");
  const url = params.resolveUrl(baseUrl);
  const failureLabel = `${params.label} PDF request failed`;
  for (const [name, value] of headers.entries()) {
    headers.set(
      name,
      unwrapSecretSentinelsForProviderEgress(value, `${failureLabel} header handoff`),
    );
  }
  const redactErrorText = createProviderErrorTextRedactor({
    headers,
    request: params.request,
    defaultAuthHeader: params.defaultAuthHeader,
  });
  const { response, release } = await postJsonRequest({
    url,
    headers,
    body: params.body,
    timeoutMs: NATIVE_PDF_PROVIDER_FETCH_TIMEOUT_MS,
    ...(params.signal ? { signal: params.signal } : {}),
    fetchFn: fetch,
    beforeRequest: () => assertProviderAuthAuthority(params.model),
    allowPrivateNetwork,
    ssrfPolicy: resolveProviderTransportSsrFPolicy({
      baseUrl,
      url,
      allowPrivateNetwork,
      trustConfiguredBaseUrlOrigin,
    }),
    dispatcherPolicy,
  });

  try {
    if (!response.ok) {
      const body = await readResponseBodySnippet(response, {
        maxBytes: NATIVE_PDF_ERROR_BODY_MAX_BYTES,
        maxChars: NATIVE_PDF_ERROR_BODY_MAX_CHARS,
        redact: redactErrorText,
      });
      throw new Error(
        `${failureLabel} (${response.status} ${redactErrorText(response.statusText)})${body ? `: ${body}` : ""}`,
      );
    }

    const json = await readProviderJsonResponse<unknown>(response, `${params.label} PDF response`);
    if (!isRecord(json)) {
      throw new Error(`${params.label} PDF response was not JSON.`);
    }
    return json;
  } finally {
    await release();
  }
}

export async function anthropicAnalyzePdf(
  params: NativePdfAnalysisParams & { maxTokens?: number },
): Promise<string> {
  const apiKey = normalizeSecretInput(params.apiKey);
  if (!apiKey) {
    throw new Error("Anthropic PDF: apiKey required");
  }

  const request = params.requestConfig?.request;
  const headers = new Headers(params.requestConfig?.headers);
  for (const [name, value] of Object.entries(request?.headers ?? {})) {
    if (value === null) {
      headers.delete(name);
    } else {
      headers.set(name, value);
    }
  }
  const hasExplicitAuthOverride =
    (request?.auth?.mode !== undefined && request.auth.mode !== "provider-default") ||
    ["authorization", "x-api-key", "api-key"].some((name) => headers.has(name));
  const usesOAuthApiKey = !hasExplicitAuthOverride && isAnthropicOAuthApiKey(apiKey);
  if (!hasExplicitAuthOverride) {
    headers.set(
      usesOAuthApiKey ? "authorization" : "x-api-key",
      usesOAuthApiKey ? `Bearer ${apiKey}` : apiKey,
    );
  }
  headers.set("anthropic-version", "2023-06-01");
  headers.set(
    "anthropic-beta",
    [
      headers.get("anthropic-beta"),
      "pdfs-2024-09-25",
      ...(usesOAuthApiKey ? ["claude-code-20250219", "oauth-2025-04-20"] : []),
    ]
      .filter(Boolean)
      .join(","),
  );
  const identity = usesOAuthApiKey
    ? buildAnthropicClaudeCodeIdentity(undefined, Object.fromEntries(headers))
    : undefined;
  const requestHeaders = identity?.headers ?? Object.fromEntries(headers);

  const json = await postNativePdfJson({
    model: params.model,
    provider: "anthropic",
    api: "anthropic-messages",
    label: "Anthropic",
    baseUrl: params.baseUrl,
    defaultBaseUrl: resolveAnthropicMessagesUrl(undefined).replace(/\/messages$/u, ""),
    resolveUrl: resolveAnthropicMessagesUrl,
    headers: requestHeaders,
    body: buildAnthropicPdfBody({
      modelId: params.modelId,
      maxTokens: params.maxTokens,
      pdfs: params.pdfs,
      prompt: params.prompt,
      system: buildAnthropicSystemBlocks(undefined, usesOAuthApiKey, undefined, identity?.version),
    }),
    request: request ? { ...request, headers: requestHeaders } : undefined,
    defaultAuthHeader: usesOAuthApiKey ? "authorization" : "x-api-key",
    signal: params.signal,
  });

  return parseAnthropicPdfResponse(json, "Anthropic");
}

function buildAnthropicPdfBody(params: {
  modelId: string;
  maxTokens?: number;
  pdfs: Array<{ base64: string }>;
  prompt: string;
  system?: unknown;
}): Record<string, unknown> {
  return {
    model: params.modelId,
    max_tokens: params.maxTokens ?? 4096,
    ...(params.system !== undefined ? { system: params.system } : {}),
    messages: [
      {
        role: "user",
        content: [
          ...params.pdfs.map((pdf) => ({
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: pdf.base64 },
          })),
          { type: "text", text: params.prompt },
        ],
      },
    ],
  };
}

function parseAnthropicPdfResponse(json: Record<string, unknown>, label: string): string {
  const responseContent = json.content;
  if (!Array.isArray(responseContent)) {
    throw new Error(label + " PDF response missing content array.");
  }
  const text = responseContent
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("");
  if (!text.trim()) {
    throw new Error(label + " PDF returned no text.");
  }
  return text.trim();
}

// FORK: native PDF analysis over GitHub Copilot /v1/messages (Claude models)
export async function copilotAnthropicAnalyzePdf(
  params: NativePdfAnalysisParams & { maxTokens?: number },
): Promise<string> {
  const apiKey = normalizeSecretInput(params.apiKey);
  if (!apiKey) {
    throw new Error("GitHub Copilot Anthropic PDF: apiKey required");
  }
  const requestHeaders: Record<string, string> = {
    ...params.requestConfig?.headers,
    Authorization: "Bearer " + apiKey,
    "anthropic-version": "2023-06-01",
  };
  const json = await postNativePdfJson({
    model: params.model,
    provider: "github-copilot",
    api: "anthropic-messages",
    label: "GitHub Copilot Anthropic",
    baseUrl: params.baseUrl,
    defaultBaseUrl: "https://api.individual.githubcopilot.com",
    resolveUrl: (baseUrl) => baseUrl.replace(/\/+$/, "") + "/v1/messages",
    headers: requestHeaders,
    body: buildAnthropicPdfBody({
      modelId: params.modelId,
      maxTokens: params.maxTokens,
      pdfs: params.pdfs,
      prompt: params.prompt,
    }),
    request: params.requestConfig?.request,
    defaultAuthHeader: "authorization",
    signal: params.signal,
  });
  return parseAnthropicPdfResponse(json, "GitHub Copilot Anthropic");
}

// FORK: native PDF analysis over OpenAI-compatible /responses (Copilot GPT/MAI models)
export async function openaiResponsesAnalyzePdf(
  params: NativePdfAnalysisParams & { maxTokens?: number; provider?: string; label?: string },
): Promise<string> {
  const apiKey = normalizeSecretInput(params.apiKey);
  const provider = params.provider ?? "github-copilot";
  const label = params.label ?? "GitHub Copilot Responses";
  if (!apiKey) {
    throw new Error(label + " PDF: apiKey required");
  }
  const requestHeaders: Record<string, string> = {
    ...params.requestConfig?.headers,
    Authorization: "Bearer " + apiKey,
  };
  const json = await postNativePdfJson({
    model: params.model,
    provider,
    api: "openai-responses",
    label,
    baseUrl: params.baseUrl,
    defaultBaseUrl: "https://api.individual.githubcopilot.com",
    resolveUrl: (baseUrl) => baseUrl.replace(/\/+$/, "") + "/responses",
    headers: requestHeaders,
    body: {
      model: params.modelId,
      max_output_tokens: params.maxTokens ?? 4096,
      input: [
        {
          role: "user",
          content: [
            ...params.pdfs.map((pdf, index) => ({
              type: "input_file",
              filename: "document-" + String(index + 1) + ".pdf",
              file_data: "data:application/pdf;base64," + pdf.base64,
            })),
            { type: "input_text", text: params.prompt },
          ],
        },
      ],
    },
    request: params.requestConfig?.request,
    defaultAuthHeader: "authorization",
    signal: params.signal,
  });
  if (json.error != null) {
    throw new Error(label + " PDF returned an error response.");
  }
  if (json.status === "failed" || json.status === "incomplete") {
    throw new Error(label + " PDF ended with status " + json.status + ".");
  }
  const output = json.output;
  if (!Array.isArray(output)) {
    throw new Error(label + " PDF response missing output array.");
  }
  const texts: string[] = [];
  for (const item of output) {
    if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) {
      continue;
    }
    for (const part of item.content) {
      if (!isRecord(part)) {
        continue;
      }
      if (part.type === "refusal") {
        throw new Error(label + " PDF request was refused.");
      }
      if (part.type === "output_text" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
  }
  const text = texts.join("").trim();
  if (!text) {
    throw new Error(label + " PDF returned no text.");
  }
  return text;
}

export async function geminiAnalyzePdf(params: NativePdfAnalysisParams): Promise<string> {
  const apiKey = normalizeSecretInput(params.apiKey);
  if (!apiKey) {
    throw new Error("Gemini PDF: apiKey required");
  }

  const transport = normalizeProviderTransportWithPlugin({
    provider: "google",
    context: {
      provider: "google",
      api: "google-generative-ai",
      baseUrl: params.baseUrl,
    },
  }) ?? { baseUrl: params.baseUrl };
  const json = await postNativePdfJson({
    model: params.model,
    provider: "google",
    api: "google-generative-ai",
    label: "Gemini",
    baseUrl: transport.baseUrl,
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    resolveUrl: (baseUrl) =>
      `${baseUrl.replace(/\/v1beta$/i, "")}/v1beta/models/${encodeURIComponent(params.modelId)}:generateContent`,
    headers: { ...params.requestConfig?.headers, "x-goog-api-key": apiKey },
    body: {
      contents: [
        {
          role: "user",
          parts: [
            ...params.pdfs.map((pdf) => ({
              inline_data: { mime_type: "application/pdf", data: pdf.base64 },
            })),
            { text: params.prompt },
          ],
        },
      ],
    },
    request: params.requestConfig?.request,
    defaultAuthHeader: "x-goog-api-key",
    signal: params.signal,
  });

  const candidates = json.candidates;
  const candidate = Array.isArray(candidates) ? candidates[0] : undefined;
  if (!candidate) {
    throw new Error("Gemini PDF returned no candidates.");
  }
  const content = isRecord(candidate) ? candidate.content : undefined;
  const parts = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
  const text = parts
    .flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    .join("");

  if (!text.trim()) {
    throw new Error("Gemini PDF returned no text.");
  }

  return text.trim();
}
