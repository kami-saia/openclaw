import os from "node:os";
import type { Command } from "commander";
import { requireTlsFingerprint } from "../../packages/gateway-client/src/client-address-utils.js";
import type { DevicePairSetupCodeResult } from "../../packages/gateway-protocol/src/schema/devices.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveGatewayPort } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasConfiguredSecretInput } from "../config/types.secrets.js";
import { resolveGatewayCredentialsWithSecretInputs } from "../gateway/credentials-secret-inputs.js";
import { trimToUndefined } from "../gateway/credentials.js";
import { ADMIN_SCOPE } from "../gateway/method-scopes.js";
import { resolveCanonicalRequiredConfiguredSecretRefInputString } from "../gateway/resolve-configured-secret-input-string.js";
import { inspectGatewayTlsCertificate } from "../infra/tls/gateway.js";
import { renderQrTerminal } from "../media/qr-terminal.ts";
import {
  decodePairingSetupCode,
  resolvePairingGatewayUrl,
  resolvePairingSetupFromConfig,
  encodePairingSetupCode,
} from "../pairing/setup-code.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { defaultRuntime } from "../runtime.js";
import {
  PAIRING_SETUP_BOOTSTRAP_PROFILE,
  VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
} from "../shared/device-bootstrap-profile.js";
import { runCommandWithRuntime } from "./cli-utils.js";
import { formatCliCommand } from "./command-format.js";
import { resolveCommandSecretRefsViaGateway } from "./command-secret-gateway.js";
import { getQrRemoteCommandSecretTargetIds } from "./command-secret-targets.js";
import { readUnlessAborted } from "./devices-cli-gateway.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import {
  callGatewayFromCliWithTransport,
  canFallbackToImplicitLocalGateway,
} from "./gateway-rpc.js";
import { formatDocsHelp } from "./help-format.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";

type QrCliOptions = {
  json?: boolean;
  setupCodeOnly?: boolean;
  ascii?: boolean;
  remote?: boolean;
  url?: string;
  publicUrl?: string;
  token?: string;
  password?: string;
  limited?: boolean;
  voiceNode?: boolean;
};

const LIMITED_TRANSPORT_WARNING =
  "This Gateway URL uses plaintext ws://, so the setup code was limited for safety. Use wss:// or Tailscale Serve, then generate a new code for full access.";

function shouldResolveLocalGatewayPasswordSecret(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  // Default/implicit password auth may require resolving a local SecretRef before encoding setup.
  if (trimToUndefined(env.OPENCLAW_GATEWAY_PASSWORD)) {
    return false;
  }
  const authMode = cfg.gateway?.auth?.mode;
  if (authMode === "password") {
    return true;
  }
  if (authMode === "token" || authMode === "none" || authMode === "trusted-proxy") {
    return false;
  }
  const envToken = trimToUndefined(env.OPENCLAW_GATEWAY_TOKEN);
  const configTokenConfigured = hasConfiguredSecretInput(
    cfg.gateway?.auth?.token,
    cfg.secrets?.defaults,
  );
  return !envToken && !configTokenConfigured;
}

type QrSetupOutput = {
  setupCode: string;
  gatewayUrl: string;
  gatewayUrls?: string[];
  auth: "token" | "password" | "trusted-proxy";
  urlSource: string;
  access: "full" | "limited" | "node";
  accessDowngraded: boolean;
};

const GATEWAY_UNAVAILABLE = Symbol("gateway-unavailable");

/**
 * The Gateway owns the device-pairing store, so a running Gateway issues the setup
 * bootstrap token. Writing it from this process would change the state database
 * behind the Gateway's admitted schema and caches
 * (docs/reference/database-schemas/integrity-and-recovery.md).
 */
async function issueQrSetupViaGateway(
  config: OpenClawConfig,
  opts: QrCliOptions,
): Promise<QrSetupOutput | null | typeof GATEWAY_UNAVAILABLE> {
  const publicUrl = trimToUndefined(opts.url) ?? trimToUndefined(opts.publicUrl);
  const bootstrapProfile = opts.voiceNode ? "voice-node" : opts.limited ? "limited" : undefined;
  let result: DevicePairSetupCodeResult | null;
  try {
    result = await readUnlessAborted((signal) =>
      callGatewayFromCliWithTransport<DevicePairSetupCodeResult>(
        "device.pair.setupCode",
        {
          ...(trimToUndefined(opts.token) ? { token: trimToUndefined(opts.token) } : {}),
          ...(trimToUndefined(opts.password) ? { password: trimToUndefined(opts.password) } : {}),
          config,
          json: opts.json === true || opts.setupCodeOnly === true,
        },
        {
          includeQr: false,
          ...(publicUrl ? { publicUrl } : {}),
          ...(opts.remote === true ? { preferRemoteUrl: true } : {}),
          ...(bootstrapProfile ? { bootstrapProfile } : {}),
        },
        {
          label: "QR device.pair.setupCode",
          defaultTimeoutMs: 10_000,
          scopes: [ADMIN_SCOPE],
          sharedStateMode: "read-only",
          signal,
        },
      ),
    );
  } catch (error) {
    if (await canFallbackToImplicitLocalGateway({ config, error })) {
      return GATEWAY_UNAVAILABLE;
    }
    throw error;
  }
  if (!result) {
    return null;
  }
  return {
    setupCode: result.setupCode,
    gatewayUrl: result.gatewayUrl,
    ...(result.gatewayUrls ? { gatewayUrls: result.gatewayUrls } : {}),
    auth: result.auth,
    urlSource: result.urlSource,
    access: result.access ?? (bootstrapProfile ? "limited" : "full"),
    accessDowngraded: result.accessDowngraded === true,
  };
}

async function resolveRemoteQrSetup(
  cfg: OpenClawConfig,
  publicUrl: string | undefined,
  opts: QrCliOptions,
): Promise<QrSetupOutput> {
  const { url, error } = await resolvePairingGatewayUrl(cfg, {
    env: process.env,
    preferRemoteUrl: true,
    networkInterfaces: os.networkInterfaces,
  });
  if (!url) {
    throwExpectedCliError(error ?? "Gateway URL unavailable.");
  }
  const remotePin = cfg.gateway?.remote?.tlsFingerprint;
  const tlsFingerprint = remotePin === undefined ? undefined : requireTlsFingerprint(remotePin);
  const { callGateway } = await import("../gateway/call.js");
  const auth = await resolveGatewayCredentialsWithSecretInputs({
    config: cfg,
    explicitAuth: { token: opts.token, password: opts.password },
    modeOverride: "remote",
    remoteTokenFallback: "remote-only",
    remotePasswordFallback: "remote-only",
  });
  const bootstrapProfile = opts.voiceNode ? "voice-node" : opts.limited ? "limited" : undefined;
  const result = await callGateway<DevicePairSetupCodeResult>({
    method: "device.pair.setupCode",
    config: { ...cfg, gateway: { ...cfg.gateway, mode: "remote" } },
    ignoreEnvUrlOverride: true,
    skipImplicitAuth: true,
    token: auth.token,
    password: auth.token ? undefined : auth.password,
    clientName: "cli",
    mode: "cli",
    scopes: [ADMIN_SCOPE],
    params: {
      publicUrl: publicUrl ?? url,
      includeQr: false,
      bootstrapProfile,
    },
  });
  const payload = decodePairingSetupCode(result.setupCode);
  if (!publicUrl && url.startsWith("wss://") && tlsFingerprint) {
    payload.tlsFingerprint = tlsFingerprint;
  }
  return {
    setupCode: encodePairingSetupCode(payload),
    gatewayUrl: payload.url,
    ...(payload.urls ? { gatewayUrls: payload.urls } : {}),
    auth: result.auth,
    urlSource: publicUrl ? result.urlSource : "gateway.remote.url",
    access: result.access ?? (bootstrapProfile ? "limited" : "full"),
    accessDowngraded: result.accessDowngraded === true,
  };
}

/** Offline path: the implicit local Gateway is not running, so this process may own the store. */
async function issueQrSetupLocally(
  loadedRaw: OpenClawConfig,
  opts: QrCliOptions,
  localGatewayAbsent?: true,
): Promise<QrSetupOutput> {
  const token = trimToUndefined(opts.token) ?? "";
  const password = trimToUndefined(opts.password) ?? "";
  const wantsRemote = opts.remote === true;
  let loaded = loadedRaw;
  let remoteDiagnostics: string[] = [];
  if (wantsRemote && !token && !password) {
    const resolvedRemote = await resolveCommandSecretRefsViaGateway({
      config: loadedRaw,
      commandName: "qr --remote",
      ...(localGatewayAbsent ? { localGatewayAbsent } : {}),
      targetIds: getQrRemoteCommandSecretTargetIds(),
    });
    loaded = resolvedRemote.resolvedConfig;
    remoteDiagnostics = resolvedRemote.diagnostics;
  }
  const cfg = {
    ...loaded,
    gateway: {
      ...loaded.gateway,
      auth: {
        ...loaded.gateway?.auth,
      },
    },
  };
  const explicitUrl = trimToUndefined(opts.url) ?? trimToUndefined(opts.publicUrl);
  if (!wantsRemote && !explicitUrl) {
    const { readActiveGatewayLockPort } = await import("../infra/gateway-lock.js");
    const listenerPort = await readActiveGatewayLockPort();
    if (listenerPort !== undefined) {
      cfg.gateway.port = listenerPort;
    }
  }
  const toStderr = opts.json === true || opts.setupCodeOnly === true;
  for (const entry of remoteDiagnostics) {
    const message = theme.warn(`[secrets] ${entry}`);
    if (toStderr) {
      defaultRuntime.error(message);
    } else {
      defaultRuntime.log(message);
    }
  }

  const authToken =
    token || (wantsRemote && !password ? trimToUndefined(cfg.gateway.remote?.token) : "");
  const authPassword =
    password ||
    (wantsRemote && !authToken ? trimToUndefined(cfg.gateway.remote?.password) : undefined);
  if (authToken) {
    cfg.gateway.auth.mode = "token";
    cfg.gateway.auth.token = authToken;
    cfg.gateway.auth.password = undefined;
  } else if (authPassword) {
    cfg.gateway.auth.mode = "password";
    cfg.gateway.auth.password = authPassword;
    cfg.gateway.auth.token = undefined;
  }
  if (
    !wantsRemote &&
    !password &&
    !token &&
    shouldResolveLocalGatewayPasswordSecret(cfg, process.env)
  ) {
    const resolvedPassword = await resolveCanonicalRequiredConfiguredSecretRefInputString({
      config: cfg,
      env: process.env,
      value: cfg.gateway.auth.password,
      path: "gateway.auth.password",
      unresolvedReasonStyle: "detailed",
    });
    if (resolvedPassword) {
      cfg.gateway.auth.password = resolvedPassword;
    }
  }

  const resolved = await resolvePairingSetupFromConfig(cfg, {
    publicUrl: explicitUrl,
    preferRemoteUrl: wantsRemote,
    ...(opts.voiceNode
      ? { bootstrapProfile: VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE }
      : opts.limited
        ? { bootstrapProfile: PAIRING_SETUP_BOOTSTRAP_PROFILE }
        : {}),
    runCommandWithTimeout: async (argv, runOpts) =>
      await runCommandWithTimeout(argv, {
        timeoutMs: runOpts.timeoutMs,
      }),
    loadLocalTlsFingerprint: async () => {
      const { readActiveGatewayLockPort } = await import("../infra/gateway-lock.js");
      const port = await readActiveGatewayLockPort({ requireInspection: true });
      if (port !== undefined) {
        const { createConfiguredGatewayLocalProbe } =
          await import("../gateway/local-http-probe.js");
        const target =
          port === resolveGatewayPort(cfg)
            ? await createConfiguredGatewayLocalProbe(cfg).resolveWebSocketTarget(port)
            : null;
        if (!target?.tlsFingerprint) {
          throwExpectedCliError(
            "The Gateway's certificate couldn't be verified, so restart the Gateway or create the pairing code in a Control UI that's already connected.",
          );
        }
        return target.tlsFingerprint;
      }
      const certificate = await inspectGatewayTlsCertificate(cfg.gateway?.tls);
      return certificate.ok ? certificate.value.fingerprintSha256 : undefined;
    },
  });

  if (!resolved.ok) {
    throwExpectedCliError(resolved.error);
  }

  return {
    setupCode: encodePairingSetupCode(resolved.payload),
    gatewayUrl: resolved.payload.url,
    ...(resolved.payload.urls ? { gatewayUrls: resolved.payload.urls } : {}),
    auth: resolved.authLabel,
    urlSource: resolved.urlSource,
    access: resolved.access,
    accessDowngraded: resolved.accessDowngraded,
  };
}

async function printQrSetup(issued: QrSetupOutput, opts: QrCliOptions): Promise<void> {
  const { setupCode } = issued;

  if (opts.json) {
    defaultRuntime.writeJson({
      setupCode,
      gatewayUrl: issued.gatewayUrl,
      ...(issued.gatewayUrls ? { gatewayUrls: issued.gatewayUrls } : {}),
      auth: issued.auth,
      urlSource: issued.urlSource,
      access: issued.access,
      ...(issued.accessDowngraded ? { accessDowngraded: true } : {}),
    });
    return;
  }

  if (opts.setupCodeOnly) {
    if (issued.accessDowngraded) {
      defaultRuntime.error(theme.warn(LIMITED_TRANSPORT_WARNING));
    }
    defaultRuntime.writeStdout(setupCode);
    return;
  }

  const lines: string[] = [
    theme.heading("Pairing QR"),
    "Scan this with the OpenClaw mobile app (Onboarding -> Scan QR).",
    "",
  ];

  if (opts.ascii !== false) {
    const qrAscii = await renderQrTerminal(setupCode, { small: true });
    lines.push(qrAscii.trimEnd(), "");
  }

  lines.push(
    `${theme.muted("Setup code:")} ${setupCode}`,
    `${theme.muted("Gateway:")} ${issued.gatewayUrl}`,
    ...(issued.gatewayUrls?.slice(1).map((url) => `${theme.muted("Fallback:")} ${url}`) ?? []),
    `${theme.muted("Auth:")} ${issued.auth}`,
    `${theme.muted("Access:")} ${issued.access}`,
    ...(issued.accessDowngraded ? [theme.warn(LIMITED_TRANSPORT_WARNING)] : []),
    `${theme.muted("Source:")} ${issued.urlSource}`,
    "",
    "Approve after scan with:",
    `  ${theme.command(formatCliCommand("openclaw devices list"))}`,
    `  ${theme.command(formatCliCommand("openclaw devices approve <requestId>"))}`,
  );

  defaultRuntime.writeStdout(lines.join("\n"));
}

export function registerQrCli(program: Command) {
  program
    .command("qr")
    .description("Generate a mobile pairing QR code and setup code")
    .addHelpText("after", () => formatDocsHelp("/cli/qr"))
    .option(
      "--remote",
      "Use gateway.remote.url and gateway.remote token/password (ignores device-pair publicUrl)",
      false,
    )
    .option("--url <url>", "Override gateway URL used in the setup payload")
    .option("--public-url <url>", "Override gateway public URL used in the setup payload")
    .option(
      "--token <token>",
      "Gateway token: authenticates the call to a running Gateway, or the setup payload when issuing offline",
    )
    .option(
      "--password <password>",
      "Gateway password: authenticates the call to a running Gateway, or the setup payload when issuing offline",
    )
    .option("--limited", "Pair with limited operator access (omit operator.admin)", false)
    .option("--voice-node", "Pair a voice node with node, read, and Talk access only", false)
    .option("--setup-code-only", "Print only the setup code", false)
    .option("--no-ascii", "Skip ASCII QR rendering")
    .option("--json", "Output JSON", false)
    .action(async (opts: QrCliOptions) => {
      await runCommandWithRuntime(defaultRuntime, async () => {
        if (opts.token && opts.password) {
          throwExpectedCliError("Use either --token or --password, not both.");
        }
        if (opts.limited && opts.voiceNode) {
          throwExpectedCliError("Use either --limited or --voice-node, not both.");
        }

        const loadedRaw = await captureRuntimeConfigAsyncReader()();
        const wantsRemote = opts.remote === true;
        const explicitUrl = trimToUndefined(opts.url) ?? trimToUndefined(opts.publicUrl);
        // A remote target issues its own code: the local Gateway's token is not redeemable there.
        if (wantsRemote && trimToUndefined(loadedRaw.gateway?.remote?.url)) {
          return printQrSetup(await resolveRemoteQrSetup(loadedRaw, explicitUrl, opts), opts);
        }
        if (wantsRemote && !opts.url && !opts.publicUrl) {
          const tailscaleMode = loadedRaw.gateway?.tailscale?.mode ?? "off";
          const hasTailscaleServe = tailscaleMode === "serve" || tailscaleMode === "funnel";
          if (!hasTailscaleServe) {
            throwExpectedCliError(
              "qr --remote requires gateway.remote.url (or gateway.tailscale.mode=serve/funnel).",
            );
          }
        }
        const viaGateway = await issueQrSetupViaGateway(loadedRaw, opts);
        if (viaGateway === null) {
          return;
        }
        // The local path writes the pairing store, so it needs exclusive offline custody:
        // a live Gateway the RPC could not reach (wrong port, missing CLI credentials,
        // dropped connection) still holds the lock, and this refuses instead of writing.
        const issued =
          viaGateway === GATEWAY_UNAVAILABLE
            ? await runWithLocalStateOwner({
                method: "device.pair.setupCode",
                params: {},
                target: "qr setup code",
                onForeignOwner: "refuse",
                onlineAlternative:
                  "The running Gateway must issue the code: make it reachable from this CLI (gateway URL/port and credentials) and rerun.",
                runLocal: async ({ localGatewayAbsent }) =>
                  await issueQrSetupLocally(loadedRaw, opts, localGatewayAbsent),
              })
            : viaGateway;
        await printQrSetup(issued, opts);
      });
    });
}
