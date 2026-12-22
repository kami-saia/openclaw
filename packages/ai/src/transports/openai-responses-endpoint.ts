import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function isOfficialOpenAIResponsesBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  const url = URL.parse(baseUrl);
  return (
    url !== null &&
    url.origin === "https://api.openai.com" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname.replace(/\/+$/, "") === "/v1"
  );
}

type ResponsesEndpoint = {
  provider: string;
  api: string;
  baseUrl?: string;
  compat?: unknown;
};

// FORK: strict trusted Copilot API origin check for ws:/responses (HTTPS, default port, root path, no userinfo/arbitrary hosts)
export function isTrustedGitHubCopilotResponsesBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  const url = URL.parse(baseUrl);
  if (!url) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const trustedHost =
    host === "copilot-proxy.githubusercontent.com" || host.endsWith(".githubcopilot.com");
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname.replace(/\/+$/, "") === "" &&
    trustedHost
  );
}

function hasResponsesWebSocketCompat(compat: unknown): boolean {
  return (
    typeof compat === "object" &&
    compat !== null &&
    // SAFETY: non-null object checked above; the field is read as unknown.
    (compat as { supportsResponsesWebSocket?: unknown }).supportsResponsesWebSocket === true
  );
}

export function resolveOfficialOpenAIResponsesApi(params: ResponsesEndpoint): string | undefined {
  return params.provider.trim().toLowerCase() === "openai" &&
    isOfficialOpenAIResponsesBaseUrl(params.baseUrl)
    ? params.api
    : undefined;
}

export function supportsNativeOpenAIResponsesEndpoint(params: ResponsesEndpoint): boolean {
  return resolveOfficialOpenAIResponsesApi(params) === "openai-responses";
}

// FORK: WebSocket Responses eligibility — OpenAI native OR Copilot models advertising ws:/responses on trusted origins
export function supportsResponsesWebSocketEndpoint(params: ResponsesEndpoint): boolean {
  if (supportsNativeOpenAIResponsesEndpoint(params)) {
    return true;
  }
  return (
    params.provider.trim().toLowerCase() === "github-copilot" &&
    params.api === "openai-responses" &&
    isTrustedGitHubCopilotResponsesBaseUrl(params.baseUrl) &&
    hasResponsesWebSocketCompat(params.compat)
  );
}

export function hasPersistentReasoningRoute(model: {
  api?: string;
  baseUrl?: string;
  params?: Record<string, unknown>;
}): boolean {
  const route = model.params?.persistentReasoning;
  return (
    isRecord(route) &&
    route.deadline === "24h" &&
    route.api === model.api &&
    route.baseUrl === model.baseUrl
  );
}
