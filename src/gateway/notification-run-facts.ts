import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_CLIENT_IDS } from "../../packages/gateway-protocol/src/client-info.js";
import { getAgentRunContext, listAgentRunsForSession } from "../infra/agent-run-registry.js";
import { readReplyOperationAcceptedUserReply } from "../sessions/reply-operation-accepted-reply.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "../shared/model-fallback-notice.js";
import type { CompletionPushConsent } from "./node-registry.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import type { NotificationRunFacts } from "./server-methods/shared-types.js";

export function captureIosCompletion(
  client: GatewayClient | null | undefined,
  versions?: ReadonlyMap<string, CompletionPushConsent>,
) {
  const deviceId = client?.connect?.device?.id;
  if (!deviceId || client?.connect?.client?.id !== GATEWAY_CLIENT_IDS.IOS_APP || !versions) {
    return undefined;
  }
  const consent = versions.get(deviceId);
  if (!consent) {
    return undefined;
  }
  let claimed = false;
  return {
    deviceId,
    profileId: client.authenticatedUserProfile?.profileId,
    peerKey: client.internal?.openclawIdPrincipal?.peerKey,
    currentVersion: () => (versions.get(deviceId) === consent ? consent.version : undefined),
    claim: () => {
      if (claimed) {
        return false;
      }
      claimed = true;
      return true;
    },
  };
}

// FORK: explicit message(action=send) deliveries to the current UI carry openclawDeliveryMirror.kind === 'message-tool-source-reply'
// on the raw transcript message before display projection strips it; those always notify normally.
export function isExplicitMessageToolSourceReply(message: unknown): boolean {
  const mirror = asOptionalRecord(asOptionalRecord(message)?.openclawDeliveryMirror);
  return mirror?.kind === "message-tool-source-reply";
}

// FORK: ephemeral status notices (compaction/reset system markers, __openclaw.statusNotice rows,
// and model-fallback transcript mirrors) silence notifications while remaining visible in history.
export function isStatusNoticeOnlyMessage(message: unknown): boolean {
  if (isExplicitMessageToolSourceReply(message)) {
    return false;
  }
  const record = asOptionalRecord(message);
  if (!record) {
    return false;
  }
  const openclaw = asOptionalRecord(record["__openclaw"]);
  if (record.role === "system") {
    return openclaw?.kind === "compaction" || openclaw?.kind === "reset";
  }
  if (record.role !== "assistant") {
    return false;
  }
  if (openclaw?.statusNotice === true) {
    return true;
  }
  return asOptionalRecord(record.openclawDeliveryMirror)?.kind === MODEL_FALLBACK_NOTICE_KIND;
}

export function shouldSuppressRunNotification(
  runId: string | undefined,
  options?: { message?: unknown; sessionKey?: string },
): boolean {
  if (isExplicitMessageToolSourceReply(options?.message)) {
    return false;
  }
  if (isStatusNoticeOnlyMessage(options?.message)) {
    return true;
  }
  let effectiveRunId = runId;
  if (!effectiveRunId && options?.sessionKey) {
    const active = listAgentRunsForSession({ sessionKey: options.sessionKey, anySessionId: true });
    if (active.length === 1) {
      effectiveRunId = active[0]!.runId;
    }
  }
  if (!effectiveRunId) {
    return false;
  }
  const run = getAgentRunContext(effectiveRunId);
  if (run?.suppressNotification !== true) {
    return false;
  }
  if (readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(effectiveRunId))) {
    return false;
  }
  return true;
}

export function captureNotificationRunFacts(runId: string): NotificationRunFacts | undefined {
  const run = getAgentRunContext(runId);
  if (!run) {
    return undefined;
  }
  return {
    automation:
      !readReplyOperationAcceptedUserReply(findSessionControllerOperationByRunId(runId)) &&
      (Boolean(run.cronRunsByJobId?.size) || isCronSessionKey(run.sessionKey)),
    ...(run.iosCompletion && run.sessionId && run.sessionKey
      ? {
          iosCompletion: {
            ...run.iosCompletion,
            sessionId: run.sessionId,
            sessionKey: run.sessionKey,
            agentId: run.agentId,
          },
        }
      : {}),
    ...(shouldSuppressRunNotification(runId) ? { suppressNotification: true as const } : {}),
    ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
  };
}

export function markMediaReply(
  facts: NotificationRunFacts | undefined,
  mediaOnly: boolean,
): NotificationRunFacts | undefined {
  return facts && mediaOnly ? { ...facts, replied: true } : facts;
}
