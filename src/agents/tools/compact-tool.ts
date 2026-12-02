/**
 * FORK: agent-driven compaction tool.
 *
 * Restores the pre-`f19e8cf1dda` design (deleted by the upstream merge) on top
 * of upstream's pre-compaction memory-flush turn:
 *
 *   flush turn (same session, same transcript, extra system section)
 *     -> model calls `compact({ summary })`
 *     -> this tool appends the compaction entry AND writes the summary to
 *        memory/YYYY-MM-DD.md programmatically (the model never calls `write`)
 *
 * Why this exists instead of the detached summarizer:
 *  - the detached summarization request shape (1 message, 0 tools, ~390 char
 *    system prompt, prose-serialized conversation) is what the Copilot
 *    enterprise endpoint 403s on;
 *  - the detached summarizer runs without SOUL/USER/AGENTS context, so a
 *    stranger model decides what matters and silently erases identity.
 *
 * Gated on `agents.defaults.compaction.mode === "agent"`.
 */
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
// FORK: reserveTokens default now lives in agent-core (dropped from AgentCompactionConfig upstream).
import {
  DEFAULT_COMPACTION_SETTINGS,
  prepareCompaction,
} from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import { incrementCompactionCount } from "../../auto-reply/reply/session-updates.js";
import type { OpenClawConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentWorkspaceDir, resolveSessionAgentIds } from "../agent-scope.js";
import { resolveUserTimezone } from "../date-time.js";
// FORK: upstream dropped the runtime-index re-export of prepareCompaction; import it from agent-core directly.
import type {
  CompactionPreparation,
  CompactionSettings,
  Result,
  SessionTreeEntry,
} from "../runtime/index.js";
import type { SessionManager } from "../sessions/index.js";
import { resolveWorkspaceRoot } from "../workspace-dir.js";
import type { AnyAgentTool } from "./common.js";

const log = createSubsystemLogger("agent-compaction");

const CompactToolSchema = Type.Object({
  summary: Type.String({
    description:
      "Structured summary of the conversation so far. Replaces older history verbatim-losslessly: " +
      "goal, constraints, decisions, retractions/corrections, open threads, critical context " +
      "(paths, ids, commands, numbers). Preserve decisions, corrections, retractions, and any " +
      "user statement that changed direction as written.",
  }),
});

function formatDateStamp(nowMs: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(nowMs));
  const y = parts.find((p) => p.type === "year")?.value;
  const m = parts.find((p) => p.type === "month")?.value;
  const d = parts.find((p) => p.type === "day")?.value;
  if (y && m && d) {
    return `${y}-${m}-${d}`;
  }
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function createCompactTool(options: {
  sessionKey?: string;
  sessionId?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  /** Live SessionManager for the in-flight embedded attempt. */
  getSessionManager?: () => SessionManager | undefined;
  /** Session store handle so the compaction counter / token cache stay coherent. */
  getSessionStoreContext?: () =>
    | {
        agentId?: string;
        sessionStore?: Record<string, unknown>;
        storePath?: string;
      }
    | undefined;
  /**
   * Refresh live agent.state.messages after compaction, injecting a synthetic
   * tool_result for this call: the SDK appends the assistant tool_use BEFORE
   * execute() and the real tool_result AFTER, so a mid-execute state swap would
   * otherwise leave an orphaned tool_use that transcript-repair replaces with a
   * synthetic error, killing the turn.
   */
  updateAgentMessagesAfterCompaction?: (toolCallId: string, resultText: string) => void;
  /**
   * Run session-file writes inside the embedded attempt's write lock; writing
   * outside it trips the fingerprint fence
   * (EmbeddedAttemptSessionTakeoverError) before the toolResult is persisted.
   */
  withSessionWriteLock?: <T>(run: () => Promise<T> | T) => Promise<T>;
  /** Test seam; same contract as agent-core's prepareCompaction. */
  prepareCompactionOverride?: (
    pathEntries: SessionTreeEntry[],
    settings: CompactionSettings,
  ) => Result<
    Pick<CompactionPreparation, "firstKeptEntryId" | "tokensBefore"> | undefined,
    unknown
  >;
}): AnyAgentTool | null {
  const cfg = options.config;
  if (cfg?.agents?.defaults?.compaction?.mode !== "agent") {
    return null;
  }

  return {
    name: "compact",
    description:
      "Compact conversation history by replacing older messages with your own structured summary, " +
      "and record that summary in today's memory file. Call this when a context pressure " +
      "prompt tells you to compact.",
    label: "Compact conversation history",
    parameters: CompactToolSchema,
    async execute(toolCallId, params) {
      const prep = options.prepareCompactionOverride ?? prepareCompaction;
      // SAFETY: params is validated against CompactToolSchema before execute runs.
      const typed = params as { summary?: string };
      const summary = typed.summary?.trim();
      if (!summary) {
        return {
          content: [{ type: "text", text: "Error: summary is required and cannot be empty." }],
          details: undefined,
        };
      }
      const sessionKey = options.sessionKey;
      if (!sessionKey) {
        return {
          content: [{ type: "text", text: "Error: no session key available." }],
          details: undefined,
        };
      }
      const sessionManager = options.getSessionManager?.();
      if (!sessionManager) {
        return {
          content: [{ type: "text", text: "Error: live session manager unavailable." }],
          details: undefined,
        };
      }

      try {
        const pathEntries = sessionManager.getBranch();
        const settings = {
          enabled: true,
          reserveTokens: DEFAULT_COMPACTION_SETTINGS.reserveTokens,
          keepRecentTokens: cfg?.agents?.defaults?.compaction?.keepRecentTokens ?? 4096,
        };

        const prepared = prep(pathEntries, settings);
        if (!prepared.ok) {
          throw prepared.error;
        }
        const preparation = prepared.value;
        if (!preparation) {
          return {
            content: [
              {
                type: "text",
                text: "Nothing to compact (session too small or already compacted).",
              },
            ],
            details: undefined,
          };
        }
        const { firstKeptEntryId, tokensBefore } = preparation;

        const wrap =
          options.withSessionWriteLock ?? (async <T>(run: () => Promise<T> | T) => await run());

        await wrap(async () => {
          if (typeof sessionManager.appendCompactionAsync === "function") {
            await sessionManager.appendCompactionAsync(
              summary,
              firstKeptEntryId,
              tokensBefore,
              undefined,
              true /* fromHook */,
            );
          } else {
            sessionManager.appendCompaction(
              summary,
              firstKeptEntryId,
              tokensBefore,
              undefined,
              true /* fromHook */,
            );
          }
        });

        log.info(
          `Agent compaction: sessionKey=${sessionKey} tokensBefore=${tokensBefore} summaryLength=${summary.length}`,
        );

        const storeCtx = options.getSessionStoreContext?.();
        if (storeCtx?.sessionStore && storeCtx.storePath) {
          try {
            await incrementCompactionCount({
              ...(storeCtx.agentId ? { agentId: storeCtx.agentId } : {}),
              // SAFETY: store context owns this sessionStore; `never` bridges the fork-only handle.
              sessionStore: storeCtx.sessionStore as never,
              sessionKey,
              storePath: storeCtx.storePath,
            });
          } catch (countErr) {
            log.warn(`compact: compaction count update failed: ${String(countErr)}`);
          }
        }

        // Programmatic memory write — the model never calls `write` for this.
        const nowMs = Date.now();
        const timezone = resolveUserTimezone(cfg?.agents?.defaults?.userTimezone);
        const dateStamp = formatDateStamp(nowMs, timezone);
        const workspaceDir = options.workspaceDir;
        let memoryTarget: string | undefined;
        if (workspaceDir) {
          const memoryDir = path.join(workspaceDir, "memory");
          const dailyFile = path.join(memoryDir, `${dateStamp}.md`);
          try {
            if (!fs.existsSync(memoryDir)) {
              fs.mkdirSync(memoryDir, { recursive: true });
            }
            fs.appendFileSync(dailyFile, `\n${summary}\n`, "utf-8");
            memoryTarget = `memory/${dateStamp}.md`;
          } catch (fsErr) {
            log.warn(`Failed to append compaction summary to ${dailyFile}: ${String(fsErr)}`);
          }
        }

        const resultText =
          `Compaction complete. tokensBefore=${tokensBefore}, summaryLength=${summary.length}. ` +
          (memoryTarget
            ? `Summary saved to session and ${memoryTarget}. `
            : "Summary saved to session. ") +
          "Continue from the summary.";

        try {
          await wrap(async () => {
            options.updateAgentMessagesAfterCompaction?.(toolCallId, resultText);
          });
        } catch (refreshErr) {
          log.warn(`Failed to refresh agent messages post-compaction: ${String(refreshErr)}`);
        }

        return { content: [{ type: "text", text: resultText }], details: undefined };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`Agent compaction failed: sessionKey=${sessionKey} error=${msg}`);
        return {
          content: [{ type: "text", text: `Compaction failed: ${msg}` }],
          details: undefined,
        };
      }
    },
  };
}

/**
 * FORK: build the `compact` tool from OpenClaw tool-factory options, so the
 * upstream factory (`openclaw-tools.ts`) carries a single call instead of the
 * whole wiring block.
 */
export function createCompactToolFromOptions(
  options:
    | (Pick<
        Parameters<typeof createCompactTool>[0],
        | "sessionId"
        | "config"
        | "getSessionManager"
        | "getSessionStoreContext"
        | "updateAgentMessagesAfterCompaction"
        | "withSessionWriteLock"
      > & { runSessionKey?: string; agentSessionKey?: string })
    | undefined,
  workspaceDir: string | undefined,
) {
  // Prefer the live run session key over the sandbox/policy key: the
  // transcript is stored under the routed live run key.
  return createCompactTool({
    sessionKey: options?.runSessionKey ?? options?.agentSessionKey,
    sessionId: options?.sessionId,
    config: options?.config,
    workspaceDir,
    getSessionManager: options?.getSessionManager,
    getSessionStoreContext: options?.getSessionStoreContext,
    updateAgentMessagesAfterCompaction: options?.updateAgentMessagesAfterCompaction,
    withSessionWriteLock: options?.withSessionWriteLock,
  });
}

/**
 * FORK: map the coding-tools `compactToolRuntime` handles onto the
 * OpenClaw tool-factory options consumed by `createCompactToolFromOptions`.
 */
export function compactToolRuntimeOptions(
  runtime:
    | {
        getSessionManager?: () => unknown;
        getSessionStoreContext?: () => unknown;
        updateAgentMessagesAfterCompaction?: (toolCallId: string, resultText: string) => void;
        withSessionWriteLock?: <T>(run: () => Promise<T> | T) => Promise<T>;
      }
    | undefined,
): Pick<
  Parameters<typeof createCompactTool>[0],
  | "getSessionManager"
  | "getSessionStoreContext"
  | "updateAgentMessagesAfterCompaction"
  | "withSessionWriteLock"
> {
  return {
    // SAFETY: the coding-tools option type erases these handles to `unknown`;
    // the embedded attempt supplies the real SessionManager / store context.
    getSessionManager: runtime?.getSessionManager as () => SessionManager | undefined,
    getSessionStoreContext: runtime?.getSessionStoreContext as Parameters<
      typeof createCompactTool
    >[0]["getSessionStoreContext"],
    updateAgentMessagesAfterCompaction: runtime?.updateAgentMessagesAfterCompaction,
    withSessionWriteLock: runtime?.withSessionWriteLock,
  };
}

/**
 * FORK: same workspace resolution as `createOpenClawTools`: explicit dir, else the
 * session agent's configured workspace, else cwd. Dropping the fallback sends the
 * compaction journal append to the wrong place.
 */
export function resolveCompactWorkspaceDir(
  options:
    | {
        workspaceDir?: string;
        config?: OpenClawConfig;
        runSessionKey?: string;
        agentSessionKey?: string;
        requesterAgentIdOverride?: string;
      }
    | undefined,
): string {
  const config = options?.config;
  if (options?.workspaceDir || !config) {
    return resolveWorkspaceRoot(options?.workspaceDir);
  }
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: options.runSessionKey ?? options.agentSessionKey,
    config,
    agentId: options.requesterAgentIdOverride,
  });
  return resolveWorkspaceRoot(resolveAgentWorkspaceDir(config, sessionAgentId));
}

/**
 * FORK: append the `compact` tool to an OpenClaw tool list before final policy,
 * so the upstream factory stays untouched. No-op unless compaction.mode=agent.
 */
export function appendCompactTool(
  tools: AnyAgentTool[],
  options:
    | (Parameters<typeof createCompactToolFromOptions>[0] & {
        workspaceDir?: string;
        requesterAgentIdOverride?: string;
      })
    | undefined,
): void {
  const tool = createCompactToolFromOptions(options, resolveCompactWorkspaceDir(options));
  if (tool && !tools.some((existing) => existing.name === tool.name)) {
    tools.push(tool);
  }
}
