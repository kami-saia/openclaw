// FORK: on-demand streaming TTS route (tts.stream -> node voice.play).
// Wired by wrapping the hooks dispatcher in server-runtime-state.ts so the
// upstream request pipeline (server-http-request.ts, at the 700-line cap) stays untouched.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import type { HooksRequestHandler } from "./server/hooks-request-handler.js";
import { VOICE_STREAM_PATH_PREFIX } from "./voice-stream-http.js";

const getVoiceStreamHttpModule = createLazyRuntimeModule(() => import("./voice-stream-http.js"));

/** True when the scoped request path targets the fork's voice-stream route. */
export function isVoiceStreamRequestPath(scopedRequestPath: string): boolean {
  return scopedRequestPath.startsWith(`${VOICE_STREAM_PATH_PREFIX}/`);
}

/**
 * Serves the fork's voice-stream route.
 *
 * The one-off path token is itself the capability, so this route authorizes on
 * possession of the URL rather than a gateway token: the player fetching it is a
 * media pipeline that cannot carry auth headers. Must stay ahead of the control-UI
 * SPA fallback, which would otherwise answer voice URLs with index.html.
 */
export async function handleVoiceStreamHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: OpenClawConfig,
): Promise<boolean> {
  return (await getVoiceStreamHttpModule()).handleVoiceStreamRequest(req, res, { config });
}

/**
 * Chains the voice-stream route ahead of the hooks dispatcher, which runs before
 * plugin routes and the control-UI SPA fallback, so server-http-request.ts carries
 * no fork lines. The voice path is fixed and never overlaps a hooks base path.
 */
export function withVoiceStreamRoute(
  handleHooksRequest: HooksRequestHandler,
  getConfig: () => OpenClawConfig,
): HooksRequestHandler {
  return async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    return isVoiceStreamRequestPath(pathname)
      ? await handleVoiceStreamHttpRequest(req, res, getConfig())
      : await handleHooksRequest(req, res);
  };
}
