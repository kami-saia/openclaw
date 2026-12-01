import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { issueDeviceBootstrapToken, revokeDeviceBootstrapToken } from "./device-bootstrap.js";
import { listLiveDeviceBootstrapTokensReadOnly } from "./device-pairing-store-readonly.js";
import { onDevicePairingAdmissionChange } from "./device-pairing-worker.js";

const tempDirs = createTrackedTempDirs();

afterEach(async () => {
  vi.useRealTimers();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  await tempDirs.cleanup();
});

describe("live bootstrap tokens for paired-tunnel admission", () => {
  it("lists issued tokens until they are revoked or expire", async () => {
    const baseDir = await tempDirs.make("openclaw-live-bootstrap-");
    const first = await issueDeviceBootstrapToken({ baseDir });
    const second = await issueDeviceBootstrapToken({ baseDir });
    expect(
      (await listLiveDeviceBootstrapTokensReadOnly(baseDir)).toSorted((a, b) =>
        a.token.localeCompare(b.token),
      ),
    ).toEqual([first, second].toSorted((a, b) => a.token.localeCompare(b.token)));

    await revokeDeviceBootstrapToken({ baseDir, token: first.token });
    expect(await listLiveDeviceBootstrapTokensReadOnly(baseDir)).toEqual([second]);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(second.expiresAtMs + 1);
    expect(await listLiveDeviceBootstrapTokensReadOnly(baseDir)).toEqual([]);
  });

  it("signals admission changes on issue and revoke", async () => {
    const baseDir = await tempDirs.make("openclaw-live-bootstrap-");
    const listener = vi.fn();
    const unsubscribe = onDevicePairingAdmissionChange(listener);
    try {
      const issued = await issueDeviceBootstrapToken({ baseDir });
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
      await revokeDeviceBootstrapToken({ baseDir, token: issued.token });
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
    } finally {
      unsubscribe();
    }
    await issueDeviceBootstrapToken({ baseDir });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
