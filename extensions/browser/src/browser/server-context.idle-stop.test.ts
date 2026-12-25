import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./server-context.chrome-test-harness.js";
import * as cdp from "./cdp.helpers.js";
import * as chromeModule from "./chrome.js";
import { createBrowserRouteDispatcher } from "./routes/dispatcher.js";
import { createBrowserRouteContext } from "./server-context.js";
import { getProfileLifecycle, stopIdleManagedBrowsers } from "./server-context.lifecycle.js";
import {
  makeBrowserProfile,
  makeBrowserServerState,
  mockLaunchedChrome,
} from "./server-context.test-harness.js";

const IDLE_MS = 7_200_000;
const chrome = {
  launch: vi.mocked(chromeModule.launchOpenClawChrome),
  stop: vi.mocked(chromeModule.stopOpenClawChrome),
  reachable: vi.mocked(chromeModule.isChromeReachable),
  ownsCdp: vi.mocked(chromeModule.isChromeCdpOwnedByPid),
  ready: vi.mocked(chromeModule.isChromeCdpReady),
};

function page(url: string, id = "tab-1") {
  return {
    id,
    type: "page",
    url,
    webSocketDebuggerUrl: `ws://127.0.0.1:18800/devtools/page/${id}`,
  };
}

function launchable(pid: number, headless = true) {
  const running = mockLaunchedChrome(chrome.launch, pid);
  running.headless = headless;
  return running;
}

async function startBrowser(options: { headless?: boolean } = {}) {
  const state = makeBrowserServerState({ profile: makeBrowserProfile({ headless: true }) });
  const ctx = createBrowserRouteContext({ getState: () => state });
  const profile = ctx.forProfile();
  const running = launchable(2001, options.headless ?? true);
  await profile.ensureBrowserAvailable();
  const runtime = state.profiles.get("openclaw");
  if (!runtime) {
    throw new Error("expected profile runtime");
  }
  chrome.reachable.mockImplementation(async () => runtime.running !== null);
  const onWarn = vi.fn();
  let current = true;
  const sweep = () =>
    stopIdleManagedBrowsers({ state, idleMs: IDLE_MS, isCurrent: () => current, onWarn });
  return {
    ctx,
    profile,
    runtime,
    running,
    sweep,
    onWarn,
    retire: () => {
      current = false;
    },
  };
}

function spyOnPages() {
  return vi.spyOn(cdp, "fetchJson").mockResolvedValue([page("chrome://newtab/")]);
}

describe("idle managed browser stop", () => {
  let readPages: ReturnType<typeof spyOnPages>;

  beforeEach(() => {
    vi.useFakeTimers();
    chrome.reachable.mockResolvedValue(false);
    chrome.ownsCdp.mockResolvedValue(true);
    chrome.ready.mockResolvedValue(true);
    readPages = spyOnPages();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("stops a blank browser after the idle time and starts a new one on demand", async () => {
    const { profile, runtime, running, sweep } = await startBrowser();
    await sweep();
    vi.advanceTimersByTime(IDLE_MS - 1);
    await sweep();
    expect(chrome.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await sweep();
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
    expect(runtime.running).toBeNull();

    const next = launchable(2002);
    await profile.ensureBrowserAvailable();
    expect(runtime.running).toBe(next);
  });

  it("does not let status and tab polling keep a blank browser running", async () => {
    const { ctx, sweep } = await startBrowser();
    const { dispatch } = createBrowserRouteDispatcher(ctx);
    await sweep();
    for (let elapsed = 0; elapsed < IDLE_MS; elapsed += 300_000) {
      vi.advanceTimersByTime(300_000);
      for (const path of ["/", "/tabs"]) {
        await expect(dispatch({ method: "GET", path })).resolves.toMatchObject({ status: 200 });
      }
    }
    await sweep();
    expect(chrome.stop).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "an explicit start",
      (h: Awaited<ReturnType<typeof startBrowser>>) => h.profile.ensureBrowserAvailable(),
    ],
    [
      "use of a selected tab",
      (h: Awaited<ReturnType<typeof startBrowser>>) => h.profile.ensureTabAvailable("tab-1"),
    ],
  ])("restarts the idle time after %s", async (_name, use) => {
    readPages.mockResolvedValue([page("about:blank")]);
    const harness = await startBrowser();
    await harness.sweep();
    vi.advanceTimersByTime(IDLE_MS);
    await use(harness);
    await harness.sweep();
    vi.advanceTimersByTime(IDLE_MS - 1);
    await harness.sweep();
    expect(chrome.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await harness.sweep();
    expect(chrome.stop).toHaveBeenCalledOnce();
  });

  it.each([
    ["a website is open", [page("https://example.com/")]],
    ["several tabs are open", [page("about:blank"), page("about:blank", "tab-2")]],
  ])("keeps running and restarts the idle time while %s", async (_name, pages) => {
    const { sweep } = await startBrowser();
    await sweep();
    vi.advanceTimersByTime(IDLE_MS);
    readPages.mockResolvedValueOnce(pages);
    await sweep();
    await sweep();
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it("keeps running and restarts the idle time when the open pages cannot be read", async () => {
    const { sweep, onWarn } = await startBrowser();
    await sweep();
    vi.advanceTimersByTime(IDLE_MS);
    readPages.mockRejectedValueOnce(new Error("CDP unavailable"));
    await sweep();
    expect(chrome.stop).not.toHaveBeenCalled();
    expect(onWarn).toHaveBeenCalledWith(expect.stringContaining("CDP unavailable"));
    await sweep();
    vi.advanceTimersByTime(IDLE_MS - 1);
    await sweep();
    expect(chrome.stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await sweep();
    expect(chrome.stop).toHaveBeenCalledOnce();
  });

  it.each(["visible", "attach-only"])("never stops a %s browser", async (kind) => {
    const { runtime, sweep } = await startBrowser({ headless: kind !== "visible" });
    if (kind === "attach-only") {
      runtime.profile = { ...runtime.profile, attachOnly: true };
    }
    await sweep();
    vi.advanceTimersByTime(IDLE_MS);
    await sweep();
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it("does not cut off a request admitted while the sweep reads pages", async () => {
    const { profile, runtime, sweep } = await startBrowser();
    await sweep();
    vi.advanceTimersByTime(IDLE_MS);
    const pages = createDeferred<{ url: string }[]>();
    getProfileLifecycle(runtime).readPages = () => pages.promise;
    const sweeping = sweep();
    pages.resolve([page("about:blank")]);
    const request = profile.isReachable();
    await expect(request).resolves.toBe(true);
    await sweeping;
    expect(chrome.stop).not.toHaveBeenCalled();
  });

  it("makes a request that arrives during the stop wait for one new browser", async () => {
    const { profile, runtime, running, sweep } = await startBrowser();
    await sweep();
    vi.advanceTimersByTime(IDLE_MS);
    const stopping = createDeferred<void>();
    const stopEntered = createDeferred<void>();
    chrome.stop.mockImplementationOnce(async () => {
      stopEntered.resolve();
      await stopping.promise;
    });
    const sweeping = sweep();
    await stopEntered.promise;
    const next = launchable(2002);
    const request = profile.ensureBrowserAvailable();
    expect(chrome.launch).toHaveBeenCalledOnce();
    stopping.resolve();
    await Promise.all([sweeping, request]);
    expect(chrome.stop).toHaveBeenCalledExactlyOnceWith(running);
    expect(chrome.launch).toHaveBeenCalledTimes(2);
    expect(runtime.running).toBe(next);
  });

  it("does nothing once the service is retired during the page read", async () => {
    const { runtime, sweep, retire } = await startBrowser();
    await sweep();
    vi.advanceTimersByTime(IDLE_MS);
    const pages = createDeferred<{ url: string }[]>();
    getProfileLifecycle(runtime).readPages = () => pages.promise;
    const sweeping = sweep();
    retire();
    pages.resolve([page("about:blank")]);
    await sweeping;
    expect(chrome.stop).not.toHaveBeenCalled();
  });
});
