import { AsyncLocalStorage } from "node:async_hooks";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { cancelStoppedBrowserLogins } from "../browser-login.js";
import { waitForBrowserStartup } from "../sdk-node-runtime.js";
import { getChromeMcpModule } from "./chrome-mcp.runtime.js";
import type { RunningChrome } from "./chrome.js";
import { stopOpenClawChrome, stopOwnedOpenClawChrome } from "./chrome.js";
import { withChromeProfileLifecycleLock } from "./chrome.profile-lifecycle-lock.js";
import {
  isLocalManagedProfile,
  resolveManagedBrowserHeadlessMode,
  type ResolvedBrowserProfile,
} from "./config.js";
import { BrowserProfileUnavailableError } from "./errors.js";
import type { ExtensionRelayResource } from "./extension-relay/relay-access.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import { getLoadedPwAiModule } from "./pw-ai-module.js";
import type { PlaywrightConnectionRetirement } from "./pw-session.js";
import type { BrowserServerState, ProfileRuntimeState } from "./server-context.types.js";

type ProfileLifecycleTerminal = "deleted" | "config-removed";

type ProfileLifecycleActor = {
  controller: AbortController;
  tail: Promise<void>;
  starts: Map<string, Promise<void>>;
  addressWarmupOnly?: boolean;
  /** When a sweep first saw only a blank page; any real use clears it. */
  blankSince?: number;
  readPages?: () => Promise<{ url: string }[]>;
  /** Requests admitted before a transition but still waiting to take their lease. */
  admissions: number;
  leases: Set<Promise<void>>;
  handles: Set<RunningChrome>;
  cleanupChromeMcp: string | undefined;
  cleanupPlaywright: Map<string, PlaywrightConnectionRetirement>;
  cleanupRelays: Set<ExtensionRelayResource>;
  terminal: ProfileLifecycleTerminal | null;
  transitionReason: string | null;
  blockedReason: string | null;
};

type ProfileTransitionOptions = {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  reason: string;
  terminal?: ProfileLifecycleTerminal;
  closeRelay?: boolean;
  closeSharedAdapters?: boolean;
  managedChrome?: "stop" | "release-profile-data";
  exposeReason?: boolean;
  afterCleanup?: () => Promise<void>;
  rollbackTerminalOnFailure?: boolean;
};

type ProfileTransitionResult = {
  stopped: boolean;
};

type ProfileLeaseContext = {
  signal: AbortSignal;
};

const profileLeaseStorage = new AsyncLocalStorage<Map<ProfileRuntimeState, ProfileLeaseContext>>();
const profileLifecycles = new WeakMap<ProfileRuntimeState, ProfileLifecycleActor>();
const stoppingBrowserRuntimes = new WeakSet<BrowserServerState>();

function createProfileLifecycleActor(): ProfileLifecycleActor {
  return {
    controller: new AbortController(),
    tail: Promise.resolve(),
    starts: new Map(),
    admissions: 0,
    leases: new Set(),
    handles: new Set(),
    cleanupChromeMcp: undefined,
    cleanupPlaywright: new Map(),
    cleanupRelays: new Set(),
    terminal: null,
    transitionReason: null,
    blockedReason: null,
  };
}

export function getProfileLifecycle(runtime: ProfileRuntimeState): ProfileLifecycleActor {
  let actor = profileLifecycles.get(runtime);
  if (!actor) {
    actor = createProfileLifecycleActor();
    profileLifecycles.set(runtime, actor);
  }
  return actor;
}

export function isBrowserRuntimeRunning(state: BrowserServerState): boolean {
  return !stoppingBrowserRuntimes.has(state);
}

export function markBrowserRuntimeStopping(state: BrowserServerState): void {
  stoppingBrowserRuntimes.add(state);
}

export class ProfileRestartRequiredError extends Error {
  constructor() {
    super("Managed browser restart requires a lifecycle transition.");
    this.name = "ProfileRestartRequiredError";
  }
}

export function isProfileRestartRequiredError(err: unknown): boolean {
  return err instanceof ProfileRestartRequiredError;
}

export function isWithinProfileOperationLease(runtime: ProfileRuntimeState): boolean {
  return profileLeaseStorage.getStore()?.has(runtime) === true;
}

function lifecycleError(profileName: string, detail: string): BrowserProfileUnavailableError {
  return new BrowserProfileUnavailableError(
    `Browser profile "${profileName}" lifecycle changed while work was pending (${detail}).`,
  );
}

function toLifecycleError(value: unknown, message: string): Error {
  return value instanceof Error ? value : new Error(message, { cause: value });
}

function assertRuntimeAdmission(state: BrowserServerState): void {
  if (!isBrowserRuntimeRunning(state)) {
    throw new BrowserProfileUnavailableError("Browser runtime is stopping.");
  }
}

function assertProfileCurrent(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  allowBlocked?: boolean;
}): void {
  assertRuntimeAdmission(params.state);
  const actor = getProfileLifecycle(params.runtime);
  if (actor.terminal) {
    throw lifecycleError(params.runtime.profile.name, actor.terminal);
  }
  if (actor.blockedReason && !params.allowBlocked) {
    throw lifecycleError(params.runtime.profile.name, actor.blockedReason);
  }
}

export function assertProfileLifecycleContext(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
}): void {
  assertProfileCurrent({ ...params, allowBlocked: true });
}

function combineSignals(lifecycleSignal: AbortSignal, callerSignal?: AbortSignal): AbortSignal {
  if (!callerSignal || callerSignal === lifecycleSignal) {
    return lifecycleSignal;
  }
  return AbortSignal.any([lifecycleSignal, callerSignal]);
}

export function waitForProfileOperation<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return racePromiseWithAbortSignal(promise, signal, (aborted) =>
    toLifecycleError(aborted.reason, "Browser operation aborted."),
  );
}

function createLease(actor: ProfileLifecycleActor): () => void {
  const { promise: settled, resolve: release } = createDeferred<void>();
  actor.leases.add(settled);
  return () => {
    actor.leases.delete(settled);
    release();
  };
}

export function getOrCreateProfileRuntime(
  state: BrowserServerState,
  profile: ResolvedBrowserProfile,
): ProfileRuntimeState {
  assertRuntimeAdmission(state);
  const current = state.profiles.get(profile.name);
  if (current) {
    return current;
  }
  const created: ProfileRuntimeState = { profile, running: null, lastTargetId: null };
  state.profiles.set(profile.name, created);
  return created;
}

export function registerProfileHandle(
  runtime: ProfileRuntimeState,
  running: RunningChrome,
): boolean {
  getProfileLifecycle(runtime).handles.add(running);
  running.proc.on("exit", () => releaseProfileHandle(runtime, running));
  if (running.proc.exitCode != null || running.proc.signalCode != null) {
    releaseProfileHandle(runtime, running);
    return false;
  }
  return true;
}

export function prepareAddressWarmupForStart(
  state: () => BrowserServerState,
  runtime: ProfileRuntimeState,
  options?: { prewarm?: true; headless?: boolean },
): Promise<ProfileTransitionResult> | undefined {
  const actor = getProfileLifecycle(runtime);
  const pendingWarmup = actor.addressWarmupOnly && actor.starts.size > 0;
  actor.addressWarmupOnly = options?.prewarm === true;
  actor.blankSince = undefined;
  if (options?.prewarm || !pendingWarmup || typeof options?.headless !== "boolean") {
    return undefined;
  }
  const current = state();
  const warmupHeadless =
    runtime.running?.headless ??
    resolveManagedBrowserHeadlessMode(current.resolved, runtime.profile).headless;
  if (options.headless !== warmupHeadless) {
    return beginProfileTransition({
      state: current,
      runtime,
      reason: "explicit browser launch mode requested",
    });
  }
  return undefined;
}

export function markProfileUsed(runtime: ProfileRuntimeState): void {
  const actor = getProfileLifecycle(runtime);
  actor.addressWarmupOnly = false;
  actor.blankSince = undefined;
}

function hasOnlyBlankPage(pages: readonly { url: string }[]): boolean {
  return (
    pages.length <= 1 &&
    pages.every(({ url }) =>
      ["about:blank", "chrome://newtab/", "chrome://new-tab-page/"].includes(url),
    )
  );
}

export function observeAddressWarmupPages(
  runtime: ProfileRuntimeState | undefined,
  pages: readonly { url: string }[],
): boolean {
  if (!runtime?.running) {
    return false;
  }
  const actor = getProfileLifecycle(runtime);
  if (!actor.addressWarmupOnly) {
    return false;
  }
  actor.addressWarmupOnly = hasOnlyBlankPage(pages);
  return actor.addressWarmupOnly;
}

export function scheduleAddressWarmupExpiry(
  state: BrowserServerState,
  runtime: ProfileRuntimeState,
  launched: RunningChrome,
  readPages: () => Promise<{ url: string }[]>,
): void {
  const actor = getProfileLifecycle(runtime);
  const unclaimed = () => actor.addressWarmupOnly && runtime.running === launched;
  async function expire() {
    if (!unclaimed()) {
      return;
    }
    const pages = await readPages().catch(async () => {
      await sleepWithAbort(1_000, undefined, { ref: false });
      return unclaimed() ? await readPages() : null;
    });
    if (pages && unclaimed() && observeAddressWarmupPages(runtime, pages)) {
      await beginProfileTransition({ state, runtime, reason: "unused address warmup" });
    }
  }
  setTimeout(() => {
    void expire().catch((error: unknown) => {
      if (unclaimed()) {
        actor.addressWarmupOnly = false;
      }
      createSubsystemLogger("browser").warn(
        `Could not retire unused Chrome warmup: ${String(error)}`,
      );
    });
  }, 30_000).unref();
}

async function stopIdleManagedBrowser(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  idleMs: number;
  isCurrent: () => boolean;
}): Promise<void> {
  const { state, runtime, idleMs } = params;
  const actor = getProfileLifecycle(runtime);
  const { running } = runtime;
  if (!running?.headless || !actor.readPages || !isLocalManagedProfile(runtime.profile)) {
    return;
  }
  const canStop = () =>
    params.isCurrent() &&
    isBrowserRuntimeRunning(state) &&
    state.profiles.get(runtime.profile.name) === runtime &&
    runtime.running === running &&
    actor.handles.size === 1 &&
    !actor.terminal &&
    !actor.blockedReason &&
    actor.admissions === 0 &&
    actor.starts.size === 0 &&
    actor.leases.size === 0;
  if (!canStop()) {
    return;
  }
  const since = actor.blankSince;
  const pages = await actor.readPages();
  if (!hasOnlyBlankPage(pages)) {
    actor.blankSince = undefined;
    return;
  }
  // No await between this check and the transition, so no request can slip in between.
  if (!canStop() || actor.blankSince !== since) {
    return;
  }
  if (since === undefined) {
    actor.blankSince = performance.now();
    return;
  }
  if (performance.now() - since < idleMs) {
    return;
  }
  await beginProfileTransition({ state, runtime, reason: "idle browser stop" });
  createSubsystemLogger("browser").info(
    `Stopped idle browser for profile "${runtime.profile.name}".`,
  );
}

/** Stops our own headless browsers once they have shown only a blank page for idleMs. */
export async function stopIdleManagedBrowsers(params: {
  state: BrowserServerState;
  idleMs: number;
  isCurrent: () => boolean;
  onWarn: (message: string) => void;
}): Promise<void> {
  for (const runtime of params.state.profiles.values()) {
    try {
      await stopIdleManagedBrowser({ ...params, runtime });
    } catch (error) {
      // An unread page list proves nothing about idleness, so the wait starts over.
      getProfileLifecycle(runtime).blankSince = undefined;
      params.onWarn(
        `could not stop idle browser for profile "${runtime.profile.name}": ${String(error)}`,
      );
    }
  }
}

export function releaseProfileHandle(runtime: ProfileRuntimeState, running: RunningChrome): void {
  getProfileLifecycle(runtime).handles.delete(running);
  if (runtime.running === running) {
    runtime.running = null;
    cancelStoppedBrowserLogins(runtime.profile.name);
  }
}

export function isProfileOperationCurrent(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  signal: AbortSignal;
}): boolean {
  const actor = getProfileLifecycle(params.runtime);
  return (
    isBrowserRuntimeRunning(params.state) &&
    !actor.terminal &&
    !actor.blockedReason &&
    !params.signal.aborted
  );
}

export async function withProfileOperationLease<T>(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  signal?: AbortSignal;
  ownership?: "caller" | "lifecycle";
  run: (signal: AbortSignal) => Promise<T>;
  commit?: (result: T) => void | Promise<void>;
}): Promise<T> {
  params.signal?.throwIfAborted();
  const actor = getProfileLifecycle(params.runtime);
  const inherited = profileLeaseStorage.getStore();
  const parent = params.ownership === "lifecycle" ? undefined : inherited?.get(params.runtime);
  if (parent) {
    const signal = combineSignals(parent.signal, params.signal);
    signal.throwIfAborted();
    assertProfileCurrent(params);
    const result = await params.run(signal);
    signal.throwIfAborted();
    assertProfileCurrent(params);
    await params.commit?.(result);
    return result;
  }

  const lifecycleSignal = actor.controller.signal;
  assertProfileCurrent(params);
  const waitForTail = () => waitForProfileOperation(actor.tail, params.signal);
  let signal: AbortSignal;
  let release: () => void;
  actor.admissions += 1;
  try {
    if (actor.starts.size > 0 && isLocalManagedProfile(params.runtime.profile)) {
      await waitForBrowserStartup(waitForTail);
    } else {
      await waitForTail();
    }
    signal =
      params.ownership === "lifecycle"
        ? lifecycleSignal
        : combineSignals(lifecycleSignal, params.signal);
    signal.throwIfAborted();
    release = createLease(actor);
  } finally {
    actor.admissions -= 1;
  }
  try {
    const leases = new Map(inherited);
    leases.set(params.runtime, { signal });
    const result = await profileLeaseStorage.run(leases, async () => await params.run(signal));
    signal.throwIfAborted();
    assertProfileCurrent(params);
    await params.commit?.(result);
    return result;
  } finally {
    release();
  }
}

export function enqueueProfileStart(params: {
  state: BrowserServerState;
  runtime: ProfileRuntimeState;
  key: string;
  signal?: AbortSignal;
  run: (signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  assertProfileCurrent(params);
  params.signal?.throwIfAborted();
  const actor = getProfileLifecycle(params.runtime);
  const existing = actor.starts.get(params.key);
  if (existing) {
    return waitForProfileOperation(existing, params.signal);
  }

  const signal = actor.controller.signal;
  const promise = actor.tail.then(async () => {
    assertProfileCurrent(params);
    signal.throwIfAborted();
    const owned = new Map(profileLeaseStorage.getStore());
    owned.set(params.runtime, { signal });
    await profileLeaseStorage.run(owned, async () => await params.run(signal));
    assertProfileCurrent(params);
    signal.throwIfAborted();
  });
  actor.starts.set(params.key, promise);
  const settleStart = () => {
    if (actor.starts.get(params.key) === promise) {
      actor.starts.delete(params.key);
    }
  };
  actor.tail = promise.then(settleStart, settleStart);
  return waitForProfileOperation(promise, params.signal);
}

function capturePlaywrightRetirement(
  actor: ProfileLifecycleActor,
  cdpUrl: string,
): PlaywrightConnectionRetirement | null {
  const retained = actor.cleanupPlaywright.get(cdpUrl);
  if (retained) {
    retained.refresh?.();
    return retained;
  }
  const retirement =
    getLoadedPwAiModule()?.retirePlaywrightBrowserConnectionExact({ cdpUrl }) ?? null;
  if (retirement?.retired) {
    actor.cleanupPlaywright.set(cdpUrl, retirement);
  }
  return retirement;
}

export function beginProfileTransition(
  params: ProfileTransitionOptions,
): Promise<ProfileTransitionResult> {
  const actor = getProfileLifecycle(params.runtime);
  const ownerProfile = params.runtime.profile;
  const managedChrome =
    params.managedChrome &&
    ownerProfile.driver === "openclaw" &&
    ownerProfile.cdpIsLoopback &&
    !ownerProfile.attachOnly
      ? { mode: params.managedChrome, profile: ownerProfile, resolved: params.state.resolved }
      : undefined;
  const hadPendingWork = actor.starts.size > 0 || actor.leases.size > 0 || actor.handles.size > 0;
  const reason = lifecycleError(params.runtime.profile.name, params.reason);

  params.runtime.externalBrowserMode = undefined;
  actor.controller.abort(reason);
  actor.controller = new AbortController();
  actor.starts.clear();
  markProfileUsed(params.runtime);
  if (params.terminal) {
    actor.terminal = params.terminal;
  }
  actor.transitionReason = params.exposeReason ? params.reason : null;
  const closeSharedAdapters = params.closeSharedAdapters !== false;
  const usesChromeMcp = getBrowserProfileCapabilities(ownerProfile).usesChromeMcp;
  if (closeSharedAdapters && usesChromeMcp) {
    actor.cleanupChromeMcp = ownerProfile.name;
  }
  const shouldClosePlaywright = closeSharedAdapters && !usesChromeMcp;
  const eagerPlaywrightRetirement = shouldClosePlaywright
    ? capturePlaywrightRetirement(actor, ownerProfile.cdpUrl)
    : null;
  const captureRelay = () => {
    const relay =
      params.closeRelay && params.state.extensionRelays?.get(params.runtime.profile.name);
    if (relay) {
      actor.cleanupRelays.add(relay);
    }
  };
  captureRelay();

  const eagerMcpClose =
    closeSharedAdapters && usesChromeMcp
      ? (getChromeMcpModule
          .peek()
          ?.then(({ closeChromeMcpSession }) => closeChromeMcpSession(ownerProfile.name))
          .catch(() => false) ?? null)
      : null;
  let cleanupCompleted = false;
  const transition = actor.tail
    .then(async () => {
      await Promise.allSettled(actor.leases);
      if (shouldClosePlaywright && hadPendingWork) {
        capturePlaywrightRetirement(actor, ownerProfile.cdpUrl);
      }
      captureRelay();
      const cleanup = async () => {
        const { state, runtime } = params;
        let stopped = hadPendingWork || Boolean(eagerPlaywrightRetirement?.retired);
        if (eagerMcpClose) {
          stopped = (await eagerMcpClose) || stopped;
        }
        let firstError: Error | undefined;
        const cleanupActor = getProfileLifecycle(runtime);
        const managedHandles = new Set(cleanupActor.handles);
        if (runtime.running) {
          managedHandles.add(runtime.running);
        }
        for (const running of managedHandles) {
          try {
            await stopOpenClawChrome(running);
            releaseProfileHandle(runtime, running);
            stopped = true;
          } catch (err) {
            firstError ??= toLifecycleError(err, "Managed browser cleanup failed.");
          }
        }

        if (cleanupActor.cleanupChromeMcp) {
          try {
            const chromeMcp = await getChromeMcpModule.peek();
            stopped =
              (await chromeMcp?.closeChromeMcpSession(cleanupActor.cleanupChromeMcp)) || stopped;
            cleanupActor.cleanupChromeMcp = undefined;
          } catch (err) {
            firstError ??= toLifecycleError(err, "Chrome MCP cleanup failed.");
          }
        }

        stopped = cleanupActor.cleanupPlaywright.size > 0 || stopped;
        for (const [cdpUrl, retirement] of cleanupActor.cleanupPlaywright) {
          try {
            await retirement.close();
            cleanupActor.cleanupPlaywright.delete(cdpUrl);
          } catch (err) {
            firstError ??= toLifecycleError(err, "Playwright cleanup failed.");
          }
        }
        for (const relay of cleanupActor.cleanupRelays) {
          try {
            await relay.close();
            cleanupActor.cleanupRelays.delete(relay);
            if (state.extensionRelays?.get(runtime.profile.name) === relay) {
              state.extensionRelays.delete(runtime.profile.name);
              const tokens = { ...state.resolved.extensionRelayInternalTokens };
              delete tokens[runtime.profile.name];
              state.resolved = { ...state.resolved, extensionRelayInternalTokens: tokens };
            }
          } catch (err) {
            firstError ??= toLifecycleError(err, "Browser relay cleanup failed.");
          }
        }
        if (firstError) {
          throw firstError;
        }
        if (managedChrome) {
          const { mode, profile, resolved } = managedChrome;
          const result = await stopOwnedOpenClawChrome(resolved, profile);
          if (result.status === "unverified") {
            const operation =
              mode === "stop"
                ? `stop browser profile "${profile.name}"`
                : `release browser profile "${profile.name}" data`;
            throw new BrowserProfileUnavailableError(
              `Cannot ${operation}: ${result.reason}. Close that browser and retry.`,
            );
          }
          cancelStoppedBrowserLogins(profile.name);
          stopped = result.status === "stopped" || stopped;
        }
        cleanupCompleted = true;
        await params.afterCleanup?.();
        actor.blockedReason = null;
        return { stopped };
      };
      return managedChrome
        ? await withChromeProfileLifecycleLock(ownerProfile.name, cleanup)
        : await cleanup();
    })
    .catch((err: unknown) => {
      if (cleanupCompleted) {
        if (params.rollbackTerminalOnFailure) {
          actor.terminal = null;
        }
        actor.blockedReason = null;
      } else {
        actor.blockedReason = `${params.reason} cleanup failed`;
      }
      throw err;
    });
  const settleTransition = () => {
    actor.transitionReason = null;
  };
  actor.tail = transition.then(settleTransition, settleTransition);
  return transition;
}
