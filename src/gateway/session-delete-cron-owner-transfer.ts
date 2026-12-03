import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronService } from "../cron/service.js";
import { resolveCronSessionTargetSessionKey } from "../cron/session-target.js";
import type { CronStoredJob } from "../cron/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";

export type CronOwnerTransferOutcome = {
  transferred: string[];
  orphaned: string[];
  failed: string[];
};

type CronOwnerTransferService = Pick<CronService, "getLoadedJobs" | "update">;

/**
 * Fork: a deleted conversation's automations keep running (upstream #199300). When one already
 * runs inside another live conversation, that conversation inherits its management so it can
 * still be bound, edited, or removed. Jobs with no live in-session home are left unchanged.
 */
export async function transferDeletedSessionCronOwnership(params: {
  cron: CronOwnerTransferService | undefined;
  cfg: OpenClawConfig;
  deletedSessionKey: string;
  isLiveSession?: (sessionKey: string) => Promise<boolean>;
}): Promise<CronOwnerTransferOutcome> {
  const outcome: CronOwnerTransferOutcome = { transferred: [], orphaned: [], failed: [] };
  const jobs =
    typeof params.cron?.getLoadedJobs === "function" ? params.cron.getLoadedJobs() : undefined;
  if (!params.cron || !jobs) {
    return outcome;
  }
  const from = params.deletedSessionKey;
  const owned = jobs.filter((job) => job.owner?.sessionKey === from);
  const isLive = params.isLiveSession ?? ((key: string) => sessionIsLive(params.cfg, key));
  for (const job of owned) {
    const to = transferTarget(job, from);
    if (!to || !(await isLive(to).catch(() => false))) {
      outcome.orphaned.push(job.id);
      continue;
    }
    try {
      await params.cron.update(
        job.id,
        {},
        { transferOwnerSession: { fromSessionKey: from, toSessionKey: to } },
      );
      outcome.transferred.push(job.id);
    } catch (error) {
      outcome.failed.push(`${job.id}: ${formatErrorMessage(error)}`);
    }
  }
  return outcome;
}

function transferTarget(job: CronStoredJob, from: string): string | undefined {
  const to = resolveCronSessionTargetSessionKey(job.sessionTarget);
  if (!to || to === from) {
    return undefined;
  }
  if (
    job.operatorSource ||
    job.streamOperatorSource ||
    job.requiresOperatorSource ||
    job.pluginCommand !== undefined
  ) {
    return undefined;
  }
  const fromAgent = parseAgentSessionKey(from)?.agentId;
  const toAgent = parseAgentSessionKey(to)?.agentId;
  // Ownership never crosses agents.
  return fromAgent && fromAgent === toAgent ? to : undefined;
}

/**
 * Fork: an automation orphaned before owner transfer existed (its owner conversation row is
 * gone) may be adopted by the live conversation it already runs in, through `cron.bind` from
 * that conversation. Same rules as the delete-time transfer, plus the caller must be that
 * conversation on the owner's agent and account. Returns the orphaned owner key to move off.
 */
export async function resolveCronOrphanAdoption(params: {
  job: CronStoredJob;
  caller: { agentId: string; sessionKey: string; accountId: string };
  ownerRowMissing: (sessionKey: string) => Promise<boolean>;
}): Promise<string | undefined> {
  const { job, caller } = params;
  const from = job.owner?.sessionKey;
  if (!from || job.sourceConversation) {
    return undefined;
  }
  const policy = job.scheduledToolPolicy;
  if (policy?.mode !== "account" || policy.ownerSessionKey !== from) {
    return undefined;
  }
  if (caller.accountId !== normalizeAccountId(policy.ownerAccountId)) {
    return undefined;
  }
  if (transferTarget(job, from) !== caller.sessionKey) {
    return undefined;
  }
  if (parseAgentSessionKey(from)?.agentId !== caller.agentId) {
    return undefined;
  }
  return (await params.ownerRowMissing(from).catch(() => false)) ? from : undefined;
}

/** True only when the conversation row is absent; an archived row is not an orphan. */
export async function sessionRowMissing(cfg: OpenClawConfig, sessionKey: string): Promise<boolean> {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return false;
  }
  const entry = await readSessionEntryInWorker({
    sessionKey,
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    readConsistency: "latest",
    projection: "list",
  });
  return !entry;
}

async function sessionIsLive(cfg: OpenClawConfig, sessionKey: string): Promise<boolean> {
  const agentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (!agentId) {
    return false;
  }
  const entry = await readSessionEntryInWorker({
    sessionKey,
    storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    readConsistency: "latest",
    projection: "list",
  });
  return Boolean(entry?.sessionId) && !entry?.archivedAt;
}
