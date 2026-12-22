import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isIrohEndpointKey,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
} from "../../infra/runtime-worker-url.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { startOpenClawIdIngressListener, type TunnelApiHandler } from "./ingress-listener.js";
import type { BrowserChannelOwner } from "./tunnel-channel-owner.js";
import { stagedKeyPath } from "./tunnel-child/keyfile.js";
import {
  parseTunnelToGatewayMessage,
  TUNNEL_STAGE_ARG,
  type TunnelReadyMessage,
  type TunnelStageMessage,
} from "./tunnel-ipc.js";
import { createTunnelSupervisor, type TunnelSupervisorStatus } from "./tunnel-supervisor.js";

const MAX_SOCKET_PATH = 100;

export type TunnelRuntimeSettings = {
  stateDir: string;
  relayUrl: string;
  relayUrls?: string[];
  forwardedProto: "http" | "https";
  /** Relay access bridge endpoint id (bare hex) the child dials, when configured. */
  relayAccessBridge?: string;
};

type RuntimeLogger = { info: (message: string) => void; warn: (message: string) => void };

/**
 * Which tunnel a runtime serves. Each profile owns its state subdirectory (endpoint
 * key, ingress socket), the transport kind its requests are marked with and its
 * log prefix, so two tunnels can run side by side with separate keys.
 */
export type TunnelRuntimeProfile = {
  /** State subdirectory and socket/pipe name stem. */
  name: string;
  transportKind: "openclaw-id-tunnel" | "paired-tunnel";
};

export const OPENCLAW_ID_TUNNEL_PROFILE: TunnelRuntimeProfile = {
  name: "openclaw-id",
  transportKind: "openclaw-id-tunnel",
};

/** Where the endpoint key and ingress socket live for a state directory. */
function resolveTunnelPaths(
  stateDir: string,
  profile: TunnelRuntimeProfile = OPENCLAW_ID_TUNNEL_PROFILE,
): { keyPath: string; socketPath: string } {
  const dir = path.join(stateDir, profile.name);
  const socketPath = path.join(dir, "ingress.sock");
  if (process.platform === "win32") {
    const id = createHash("sha256").update(stateDir).digest("hex").slice(0, 16);
    return {
      keyPath: path.join(dir, "endpoint.key"),
      socketPath: `\\\\.\\pipe\\${profile.name}-${id}`,
    };
  }
  if (socketPath.length <= MAX_SOCKET_PATH) {
    return { keyPath: path.join(dir, "endpoint.key"), socketPath };
  }
  const id = createHash("sha256").update(stateDir).digest("hex").slice(0, 16);
  return {
    keyPath: path.join(dir, "endpoint.key"),
    socketPath: path.join(
      resolvePreferredOpenClawTmpDir(),
      `${profile.name}-${id}`,
      "ingress.sock",
    ),
  };
}

/** The tunnel child's endpoint key file (K_srv) for a state directory. */
export function tunnelKeyPath(
  stateDir: string,
  profile: TunnelRuntimeProfile = OPENCLAW_ID_TUNNEL_PROFILE,
): string {
  return resolveTunnelPaths(stateDir, profile).keyPath;
}

const STAGE_TIMEOUT_MS = 30_000;

async function askStageChild(message: TunnelStageMessage): Promise<string | null> {
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  const child = fork(fileURLToPath(entry), [TUNNEL_STAGE_ARG], {
    env: resolveRuntimeWorkerEnv(entry, process.env),
    execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1),
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const gone = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const answer = new Promise<string | null | undefined>((resolve) => {
    child.on("message", (raw) => {
      const reply = parseTunnelToGatewayMessage(raw);
      if (reply?.type === "staged") {
        resolve(reply.endpointKey);
      }
    });
    void gone.then(() => resolve(undefined));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), STAGE_TIMEOUT_MS);
  try {
    child.send(message, (error) => {
      if (error) {
        child.kill("SIGKILL");
      }
    });
    const endpointKey = await answer;
    if (endpointKey === undefined) {
      throw new Error(`the tunnel child could not ${message.type} the next endpoint key`);
    }
    return endpointKey;
  } finally {
    await gone;
    clearTimeout(timer);
  }
}

export async function stageEndpointKey(stateDir: string): Promise<IrohEndpointKey> {
  const keyPath = stagedKeyPath(tunnelKeyPath(stateDir));
  const endpointKey = await askStageChild({ type: "stage", keyPath });
  if (!isIrohEndpointKey(endpointKey)) {
    throw new Error("the tunnel child staged a malformed endpoint key");
  }
  return endpointKey;
}

export async function discardStagedEndpointKey(stateDir: string, keep: string): Promise<void> {
  await askStageChild({ type: "discard", keyPath: stagedKeyPath(tunnelKeyPath(stateDir)), keep });
}

export async function startTunnelRuntime(params: {
  settings: TunnelRuntimeSettings;
  gatewayServer: () => HttpServer | undefined;
  membership: { seq: number; admitted: string[] };
  boundEndpointKey: () => string | undefined;
  log: RuntimeLogger;
  onStatus?: (status: TunnelSupervisorStatus) => void;
  handleApi?: TunnelApiHandler;
  /** Which tunnel this runtime serves; defaults to OpenClaw ID. */
  profile?: TunnelRuntimeProfile;
  /** Called with each ready report, including the child's endpoint key. */
  onReady?: (ready: TunnelReadyMessage) => void;
  answerBrowserChannel?: BrowserChannelOwner;
}) {
  const profile = params.profile ?? OPENCLAW_ID_TUNNEL_PROFILE;
  const { keyPath, socketPath } = resolveTunnelPaths(params.settings.stateDir, profile);
  const listener = await startOpenClawIdIngressListener({
    socketPath,
    gatewayServer: params.gatewayServer,
    log: params.log,
    transportKind: profile.transportKind,
    logPrefix: profile.name,
    ...(params.answerBrowserChannel
      ? { channel: (id: number, peer: string) => supervisor.resolveChannel(id, peer) }
      : { handleApi: params.handleApi }),
  });
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  const supervisor = createTunnelSupervisor({
    launch: { entry, execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1) },
    answerBrowserChannel: params.answerBrowserChannel,
    startMessage: () => {
      const expectedEndpointKey = params.boundEndpointKey();
      return {
        type: "start",
        relayUrl: params.settings.relayUrl,
        ...(params.settings.relayUrls ? { relayUrls: params.settings.relayUrls } : {}),
        keyPath,
        ...(expectedEndpointKey ? { expectedEndpointKey } : {}),
        ingress: { socketPath: listener.socketPath, proxyToken: listener.proxyToken },
        forwardedProto: params.settings.forwardedProto,
        ...(params.settings.relayAccessBridge
          ? { relayAccessBridge: params.settings.relayAccessBridge }
          : {}),
      };
    },
    log: params.log,
    logPrefix: profile.name,
    onStatus: params.onStatus,
    onReady: (ready) => {
      params.log.info(
        `${profile.name}: tunnel ready (${ready.keyCreated ? "new" : "existing"} endpoint key)`,
      );
      params.onReady?.(ready);
    },
  });
  supervisor.pushMembership(params.membership.seq, params.membership.admitted);
  supervisor.start();
  return {
    settings: params.settings,
    supervisor,
    pushMembership(seq: number, admitted: string[]): void {
      supervisor.pushMembership(seq, admitted);
    },
    async stop(): Promise<void> {
      await supervisor.stop();
      await listener.close();
    },
  };
}

export type TunnelRuntime = Awaited<ReturnType<typeof startTunnelRuntime>>;
