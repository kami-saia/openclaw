import path from "node:path";
import { expect, test, vi } from "vitest";
import { resolveCronBindParent } from "../cron/bind-parent.js";
import { createAccountCronScheduledToolPolicy } from "../cron/scheduled-tool-policy.js";
import { CronService } from "../cron/service.js";
import { loadCronStore } from "../cron/store.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { admitGatewayCronOccurrence } from "./server-cron-event-dispatch.js";
import { cronJobMatchesCallerScope } from "./server-methods/cron-caller-scope.js";
import {
  createSessionAutomationSource,
  registerSessionAutomationSource,
  sessionHasAutomation,
  unregisterSessionAutomationSource,
} from "./session-automation-index.js";
import { resolveCronOrphanAdoption } from "./session-delete-cron-owner-transfer.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { writeSessionStore } from "./test-helpers.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();

test("deleting a conversation does not disable its linked command automation", async () => {
  const { dir } = await createSessionStoreDir();
  const key = "agent:main:dashboard:command-owner";
  const sessionId = "command-owner";
  await writeSessionStore({ entries: { [key]: sessionStoreEntry(sessionId) } });
  const cfg = (await getGatewayConfigModule()).getRuntimeConfig();
  const command = vi.fn(async () => ({ status: "ok" as const }));
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
    runCommandJob: command,
    admitScheduledOccurrence: ({ job }) =>
      admitGatewayCronOccurrence(job, () => ({ cfg, agentId: "main" })),
  });
  const source = createSessionAutomationSource(cron, true);
  try {
    const job = await cron.add(
      {
        name: "Nightly backup",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "command", argv: ["echo", "synthetic backup"] },
      },
      { sourceConversation: { sessionKey: key, sessionId } },
    );
    registerSessionAutomationSource(source);
    expect(sessionHasAutomation(key, cfg, "main")).toBe(true);
    const deleted = await directSessionReq("sessions.delete", { key }, { context: { cron } });
    expect(deleted).toMatchObject({ ok: true, payload: { deleted: true } });
    expect((await loadSessionEntryAsync(key)).entry).toBeUndefined();
    expect(cron.getJob(job.id)?.enabled).toBe(true);

    // Real deletion, storage and occurrence admission; only the host command is synthetic.
    await cron.run(job.id, "force");
    expect(command).toHaveBeenCalledOnce();
    expect(cron.getJob(job.id)).toMatchObject({ enabled: true, state: { lastRunStatus: "ok" } });
  } finally {
    unregisterSessionAutomationSource(source);
    cron.stop();
    await cron.waitForIdle();
  }
});

test("deleting a conversation hands its in-session automations to the conversation they run in", async () => {
  const { dir } = await createSessionStoreDir();
  const creator = "agent:main:dashboard:creator";
  const home = "agent:main:dashboard:home";
  await writeSessionStore({
    entries: {
      [creator]: sessionStoreEntry("creator"),
      [home]: sessionStoreEntry("home"),
    },
  });
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
  const policy = createAccountCronScheduledToolPolicy({
    ownerSessionKey: creator,
    ownerAccountId: "default",
  });
  const owner = { agentId: "main", sessionKey: creator, accountId: "default" };
  const runtimeAuthority = {
    version: 1 as const,
    runtimeId: "test-runtime",
    namespace: "test-authority",
    payload: { retained: true },
  };
  try {
    await cron.start();
    const inSession = await cron.add(
      {
        name: "Pre-open",
        enabled: true,
        owner,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: `session:${home}`,
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "review", toolsAllow: ["read"] },
      },
      {
        scheduledToolPolicy: policy,
        sourceConversation: { sessionKey: creator, sessionId: "creator" },
        captureRuntimeAuthority: () => runtimeAuthority,
      },
    );
    const detached = await cron.add(
      {
        name: "Detached",
        enabled: true,
        owner,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "review", toolsAllow: ["read"] },
      },
      { scheduledToolPolicy: policy },
    );
    expect(cron.getJob(inSession.id)?.scheduledToolPolicy).toMatchObject({
      ownerSessionKey: creator,
    });

    const deleted = await directSessionReq(
      "sessions.delete",
      { key: creator },
      { context: { cron } },
    );
    expect(deleted).toMatchObject({ ok: true, payload: { deleted: true } });

    const moved = cron.getJob(inSession.id);
    expect(moved).toMatchObject({
      enabled: true,
      owner: { agentId: "main", sessionKey: home, accountId: "default" },
      scheduledToolPolicy: { mode: "account", ownerSessionKey: home, ownerAccountId: "default" },
      payload: { toolsAllow: ["read"] },
    });
    expect(moved?.sourceConversation).toBeUndefined();
    expect(resolveCronBindParent(moved!)).toEqual({ parentSessionKey: home });
    const persisted = (await loadCronStore(path.join(dir, "cron", "jobs.json"))).jobs.find(
      (job) => job.id === inSession.id,
    );
    expect(persisted?.runtimeAuthority).toEqual(runtimeAuthority);
    expect(persisted?.runtimeAuthorityRecoveryRequired).not.toBe(true);
    const cfg = (await getGatewayConfigModule()).getRuntimeConfig();
    const occurrence = await admitGatewayCronOccurrence(persisted!, () => ({
      cfg,
      agentId: "main",
    }));
    try {
      expect(occurrence.pause).toBeUndefined();
    } finally {
      occurrence.release();
    }
    await cron.update(
      inSession.id,
      {},
      {
        bindSourceConversation: { sessionKey: home, sessionId: "home" },
      },
    );
    expect(cron.getJob(inSession.id)?.sourceConversation).toEqual({
      sessionKey: home,
      sessionId: "home",
    });
    expect(
      cronJobMatchesCallerScope({
        job: moved!,
        callerScope: { kind: "agentTool", agentId: "main", sessionKey: home, accountId: "default" },
        defaultAgentId: "main",
      }),
    ).toBe(true);
    expect(cron.getJob(detached.id)).toMatchObject({
      enabled: true,
      owner: { sessionKey: creator },
      scheduledToolPolicy: { ownerSessionKey: creator },
    });
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

test("owner transfer refuses a target the job does not run in", async () => {
  const { dir } = await createSessionStoreDir();
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
  const creator = "agent:main:dashboard:creator";
  try {
    await cron.start();
    const job = await cron.add(
      {
        name: "Pre-open",
        enabled: true,
        owner: { agentId: "main", sessionKey: creator, accountId: "default" },
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "session:agent:main:dashboard:home",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "review", toolsAllow: ["read"] },
      },
      {
        scheduledToolPolicy: createAccountCronScheduledToolPolicy({
          ownerSessionKey: creator,
          ownerAccountId: "default",
        }),
      },
    );
    await expect(
      cron.update(
        job.id,
        {},
        {
          transferOwnerSession: {
            fromSessionKey: creator,
            toSessionKey: "agent:main:dashboard:elsewhere",
          },
        },
      ),
    ).rejects.toThrow(/must be the conversation the job runs in/);
    expect(cron.getJob(job.id)?.owner?.sessionKey).toBe(creator);
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});

test("an orphaned in-session automation is adopted and bound by the conversation it runs in", async () => {
  const { dir } = await createSessionStoreDir();
  const gone = "agent:main:discord:channel:gone";
  const home = "agent:main:dashboard:home";
  await writeSessionStore({ entries: { [home]: sessionStoreEntry("home") } });
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
  });
  const policy = createAccountCronScheduledToolPolicy({
    ownerSessionKey: gone,
    ownerAccountId: "default",
  });
  try {
    await cron.start();
    const job = await cron.add(
      {
        name: "Pre-open",
        enabled: true,
        owner: { agentId: "main", sessionKey: gone, accountId: "default" },
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: `session:${home}`,
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "review", toolsAllow: ["read"] },
      },
      { scheduledToolPolicy: policy },
    );
    const caller = { agentId: "main", sessionKey: home, accountId: "default" };
    const missing = async (key: string) => key === gone;
    expect(await resolveCronOrphanAdoption({ job, caller, ownerRowMissing: missing })).toBe(gone);
    // A live (or archived) owner row is not an orphan.
    expect(
      await resolveCronOrphanAdoption({ job, caller, ownerRowMissing: async () => false }),
    ).toBeUndefined();
    // Only the conversation the job runs in, on the owner's account and agent, adopts it.
    for (const other of [
      { ...caller, sessionKey: "agent:main:dashboard:elsewhere" },
      { ...caller, accountId: "work" },
      { ...caller, agentId: "ops" },
    ]) {
      expect(
        await resolveCronOrphanAdoption({ job, caller: other, ownerRowMissing: missing }),
      ).toBeUndefined();
    }

    await cron.update(
      job.id,
      {},
      {
        transferOwnerSession: { fromSessionKey: gone, toSessionKey: home },
        bindSourceConversation: { sessionKey: home, sessionId: "home" },
      },
    );
    const adopted = cron.getJob(job.id);
    expect(adopted).toMatchObject({
      enabled: true,
      owner: { agentId: "main", sessionKey: home, accountId: "default" },
      scheduledToolPolicy: { mode: "account", ownerSessionKey: home, ownerAccountId: "default" },
      sourceConversation: { sessionKey: home, sessionId: "home" },
      payload: { toolsAllow: ["read"] },
    });
    expect(
      cronJobMatchesCallerScope({
        job: adopted!,
        callerScope: { kind: "agentTool", ...caller },
        defaultAgentId: "main",
      }),
    ).toBe(true);
    // Bound now, so it is no longer an adoption candidate.
    expect(
      await resolveCronOrphanAdoption({ job: adopted!, caller, ownerRowMissing: missing }),
    ).toBeUndefined();
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
});
