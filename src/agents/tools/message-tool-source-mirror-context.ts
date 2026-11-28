import type { ChannelThreadingToolContext } from "../../channels/plugins/types.core.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";

/**
 * WebChat and inter-session turns carry no channel source in their capability. Their session's
 * own external route still identifies sends that belong in its history. Mirror-only: never used
 * for authorization or delivery, and the mirror still requires the delivered target to match.
 */
export function resolveMessageToolSourceMirrorContext(params: {
  trustedToolContext: unknown;
  toolContext: ChannelThreadingToolContext | undefined;
  currentChannelProvider: string | undefined;
  agentAccountId: string | undefined;
}): { toolContext: ChannelThreadingToolContext; requesterAccountId?: string } | undefined {
  const { toolContext } = params;
  if (
    params.trustedToolContext ||
    !toolContext ||
    normalizeMessageChannel(params.currentChannelProvider) !== INTERNAL_MESSAGE_CHANNEL ||
    normalizeMessageChannel(toolContext.currentChannelProvider) === INTERNAL_MESSAGE_CHANNEL
  ) {
    return undefined;
  }
  return { toolContext, requesterAccountId: params.agentAccountId };
}
