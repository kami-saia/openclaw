// FORK: GitHub Copilot System One (/v1/systemone) decision evaluation runtime
import {
  decodeSystemOneResponse,
  encodeSystemOneQuestions,
  isDecisionBatchV1Representable,
  validateDecisionBatchV2,
  validateDecisionResultV2,
  type DecisionBatchV2,
  type DecisionProviderV2,
  type ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { evaluateDecisionHttp } from "openclaw/plugin-sdk/decisions-http-runtime";
import { PROVIDER_ID } from "./models.js";
import { DEFAULT_COPILOT_API_BASE_URL } from "./runtime-auth.js";
import { buildCopilotRuntimeHeaders } from "./runtime-identity.js";

const SYSTEMONE_ENDPOINT_PATH = "v1/systemone";
const MAX_CHOICE_OPTIONS = 255;
const MIN_CHOICE_OPTIONS = 2;
const MAX_SCORE_LEVELS = 10;
const MIN_SCORE_LEVELS = 2;

function isCopilotSystemOneBatchSupported(batch: DecisionBatchV2): boolean {
  if (!validateDecisionBatchV2(batch) || !isDecisionBatchV1Representable(batch)) {
    return false;
  }
  if (batch.state.type !== "text" && batch.state.type !== "json") {
    return false;
  }
  for (const question of Object.values(batch.questions)) {
    if (question.type === "choice") {
      const count = Object.keys(question.criteria).length;
      if (count < MIN_CHOICE_OPTIONS || count > MAX_CHOICE_OPTIONS) {
        return false;
      }
    } else if (question.type === "score") {
      const count = question.criteria.length;
      if (count < MIN_SCORE_LEVELS || count > MAX_SCORE_LEVELS) {
        return false;
      }
    } else if (question.type !== "boolean") {
      return false;
    }
  }
  return true;
}

export async function evaluateGithubCopilotDecision(
  batch: DecisionBatchV2,
  context: Parameters<DecisionProviderV2["evaluate"]>[1],
): Promise<ProviderDecisionOutcomeV2> {
  context.signal.throwIfAborted();
  if (!isCopilotSystemOneBatchSupported(batch)) {
    return { status: "unavailable", reason: "unsupported-input" };
  }
  const apiKey = context.auth.apiKey?.trim();
  if (
    !apiKey ||
    (context.auth.mode !== "api-key" &&
      context.auth.mode !== "token" &&
      context.auth.mode !== "oauth")
  ) {
    return { status: "unavailable", reason: "credentials-unavailable" };
  }
  if (batch.state.type !== "text" && batch.state.type !== "json") {
    return { status: "unavailable", reason: "unsupported-input" };
  }
  const state = batch.state.type === "text" ? batch.state.text : batch.state.value;
  const body = JSON.stringify({
    model: context.model.id,
    state,
    questions: encodeSystemOneQuestions(batch),
  });
  const baseUrl = context.model.baseUrl?.trim() || DEFAULT_COPILOT_API_BASE_URL;
  const normalizedContext = {
    ...context,
    auth: { apiKey, mode: "api-key" as const },
  };
  return evaluateDecisionHttp(normalizedContext, {
    provider: PROVIDER_ID,
    baseUrl,
    endpointPath: SYSTEMONE_ENDPOINT_PATH,
    body,
    requestHeaders: buildCopilotRuntimeHeaders({ headers: context.model.headers }),
    decode(payload) {
      const decoded = decodeSystemOneResponse(batch, payload);
      if (!validateDecisionResultV2(batch, decoded, context.model.inference?.decision)) {
        return { status: "unavailable", reason: "invalid-response" };
      }
      return { status: "ok", result: decoded };
    },
  });
}
