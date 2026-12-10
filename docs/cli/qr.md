---
summary: "CLI reference for `openclaw qr` (generate mobile pairing QR + setup code)"
read_when:
  - You want to pair a mobile node app with a gateway quickly
  - You need setup-code output for remote/manual sharing
title: "QR"
---

# `openclaw qr`

Generate a mobile pairing QR and setup code from your current Gateway configuration.

The legacy [`openclaw clawbot qr`](/cli/clawbot) alias accepts every flag below.

```bash
openclaw qr
openclaw qr --setup-code-only
openclaw qr --json
openclaw qr --remote
openclaw qr --limited
openclaw qr --voice-node
openclaw qr --url wss://gateway.example/ws
```

Official OpenClaw iOS and Android apps connect automatically when their
setup-code metadata matches. If a request remains pending (for example, for a
non-official client or mismatched metadata), review and approve it:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

The printed approval commands preserve the active profile or container context.

The QR image and setup code are short-lived bearer credentials. OpenClaw writes
them directly to stdout, outside its file logs. Share them only with the device
you intend to pair.

## Options

- `--remote`: prefer `gateway.remote.url` and remote credentials; fall back to Tailscale Serve/Funnel when the remote URL is unset. Ignores `device-pair` plugin `publicUrl`; explicit `--url` or `--public-url` still takes precedence.
- `--url <url>`: override the gateway URL used in the payload
- `--public-url <url>`: override the public URL used in the payload
- `--token <token>`: gateway token; authenticates the call to a running Gateway, or the setup payload when issuing offline
- `--password <password>`: gateway password; authenticates the call to a running Gateway, or the setup payload when issuing offline
- `--limited`: omit administrative Gateway access from the handed-off operator token
- `--voice-node`: issue node credentials plus only `operator.read` and `operator.talk`
- `--setup-code-only`: print only the setup code; `--json` takes precedence and emits the JSON document instead
- `--no-ascii`: skip ASCII QR rendering
- `--json`: emit JSON (`setupCode`, `gatewayUrl`, optional `gatewayUrls`, `auth`, `access`, optional `accessDowngraded`, `urlSource`)

`--token` and `--password` are mutually exclusive. `--limited` and `--voice-node` are mutually exclusive.

## Who issues the code

The Gateway owns the device-pairing store, so `openclaw qr` asks the running Gateway to issue the setup code (`device.pair.setupCode`, which needs `operator.admin`). `--token` and `--password` authenticate that call, and the Gateway resolves the payload URL from its own configuration plus `--url`, `--public-url`, and `--remote`.

When the implicit local Gateway is not reachable, the CLI issues the code itself from local configuration, but only after taking exclusive offline ownership of the state directory. If a Gateway still holds that ownership (for example on another port, or the CLI lacks its credentials), `openclaw qr` refuses rather than writing behind it. It never falls back for an explicit or remote Gateway target, or when the Gateway refuses the request.

With a running Gateway, `urlSource` reports `request.publicUrl` when `--url` or `--public-url` is passed.

## Setup code contents

The setup code carries an opaque, short-lived `bootstrapToken`, not the shared gateway token/password. For a `wss://` endpoint (or same-host loopback), the default bootstrap flow issues:

- a primary `node` token with `scopes: []`
- a full native-mobile `operator` handoff token with `operator.admin`, `operator.approvals`, `operator.read`, `operator.talk.secrets`, and `operator.write`

Use `--limited` to keep the same node token while omitting `operator.admin` from the operator handoff. Pairing-mutation scope is never handed off by a setup code.

Use `--voice-node` for an embedded or room voice client. It keeps the node token and hands off a separate operator token limited to `operator.read` and `operator.talk`; it cannot send messages, mutate configuration, or invoke general write-scoped Gateway methods.

Plaintext LAN `ws://` setup remains available, but OpenClaw automatically uses
the limited profile because a network observer could capture and race the bearer
bootstrap token. Configure `wss://` or Tailscale Serve, then generate a new code
to get full access.

## Gateway certificate

For a direct TLS connection to a running local Gateway, `openclaw qr` checks
that the Gateway serves the configured certificate before printing a code. If
you replaced the certificate and key while automatic reload was off, the old
certificate is still in use. Restart the Gateway when you're ready to use the
replacement, then run `openclaw qr` again. When the Gateway is stopped, the CLI
can still prepare a code using the configured certificate.

## Gateway URL resolution

Mobile pairing rejects Tailscale/public `ws://` gateway URLs: use Tailscale Serve/Funnel or a `wss://` gateway URL for those. Private LAN addresses and `.local` Bonjour hosts remain supported over plain `ws://`, with limited operator access as described above.

The QR command advertises Tailscale URLs only when OpenClaw owns the route through `gateway.tailscale.mode=serve|funnel`. Legacy external Serve routes that target the ordinary Gateway listener are not advertised because that listener rejects Tailscale-shaped proxy ingress.

If an older setup used `gateway.bind=lan` with a persistent default HTTPS Serve
route, run `openclaw doctor` to inspect it. Doctor does not migrate or clear the
route because its status cannot prove who owns it, even with `--fix`; if you
confirm it is stale, clear only its root handler, configure
`gateway.bind=loopback` plus `gateway.tailscale.mode=serve` manually, and restart
the Gateway. Custom Serve ports and retired named-Service routes require the
same manual cleanup; Doctor prints the relevant guidance.

Unless `--url` or `--public-url` is supplied, `--remote` requires either
`gateway.remote.url` or `gateway.tailscale.mode=serve|funnel` before URL resolution
runs. `gateway.publicOrigin` alone does not satisfy that prerequisite.

When `gateway.roles.default` is set, full and limited phone setup codes prefer
a non-loopback `gateway.publicOrigin` so the app can sign in through the
Gateway's identity proxy. A loopback origin points back at the phone and stays
last in the discovery order. Node join codes and voice-node codes keep their
configured pairing route. Explicit `--url`, `--public-url`, and `--remote`
selections take precedence.

Otherwise, local QR setup checks `plugins.entries.device-pair.config.publicUrl`,
Tailscale Serve/Funnel, `gateway.remote.url`, and bind-derived addresses in order.
It uses `gateway.publicOrigin` as the final fallback. For a bind-derived address,
the QR command uses the running local Gateway's port (including a foreground
`--port` override), or the configured port if the Gateway is stopped. An explicit
`OPENCLAW_GATEWAY_PORT` in the QR shell still takes precedence.

QR setup, join codes, and cloud enrollment preserve context paths in fully
qualified URLs. The device-pair plugin's `/pair` command retains its historical
origin-only URLs, including when the configured `publicUrl` contains a path.

## Relay access

When paired-tunnel relay access is on (`gateway.pairedTunnel.enabled` with
`relayUrl`) and its tunnel is running, codes issued by the Gateway also carry
`relay: { url, pk }`: the relay URL and the Gateway's tunnel endpoint key
(`iroh:<hex>`). A client that understands it dials the Gateway end to end
encrypted through that relay when no direct URL works; older clients ignore the
field. The Gateway admits the code's one-time tunnel key before it returns the
code, so it is dialable as soon as it is shown.

With a relay, a loopback-only Gateway can issue codes instead of failing with
the loopback-only error. Their `url` is `ws://127.0.0.1:<port>` (`wss://` with
Gateway TLS) with `urlSource` `gateway.pairedTunnel`: it only names the path the
tunnel forwards to. Clients must not dial a loopback `url` when `relay` is
present and go straight to the relay. These codes get full access, because the
bootstrap token only travels inside the tunnel.

A relay you host yourself can serve only this Gateway's devices: point
iroh-relay's HTTP access check at the Gateway, which answers `true` only for its
own tunnel key and the keys the tunnel admits, so revoking a device also cuts it
off at the relay. See [`gateway.pairedTunnel`](/gateway/config-gateway).

A plaintext LAN `ws://` URL stays limited even with a relay, since the client
may still send the token over that direct route first. Join URLs and codes the
CLI issues offline name no relay.

## Auth resolution (no `--remote`)

Gateways with `gateway.auth.mode="trusted-proxy"` can generate setup codes without a shared token or password.
The proxy still authenticates the mobile connection before it reaches the Gateway.
The setup code does not bypass Cloudflare Access or another proxy login.
Bootstrap expiry, device binding, and access profiles stay the same.

When no CLI auth override is passed, local gateway auth SecretRefs resolve as follows:

| Condition                                                                                                                    | Resolves                                  |
| ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `gateway.auth.mode="token"`, or inferred mode with no winning password source                                                | `gateway.auth.token`                      |
| `gateway.auth.mode="password"`, or inferred mode with no winning token from auth/env                                         | `gateway.auth.password`                   |
| Both `gateway.auth.token` and `gateway.auth.password` are configured (including SecretRefs) and `gateway.auth.mode` is unset | fails; set `gateway.auth.mode` explicitly |

## Auth resolution (`--remote`)

When `gateway.remote.url` is configured, `--remote` asks that Gateway to issue the setup code. The CLI must be authorized to administer it. `--url` and `--public-url` change the address printed for the phone, not where the CLI sends its credentials. If the remote Gateway refuses the request or is offline, no setup code is printed.

For a configured remote Gateway, the CLI uses `--token` or `--password`, or resolves the `gateway.remote` credentials from its own configuration. It does not send the local Gateway’s credentials to the remote address.

When there is no configured remote URL, the existing Tailscale Serve/Funnel flow resolves active remote SecretRefs from the active Gateway snapshot.

<Note>
The configured remote Gateway must support `device.pair.setupCode`. Snapshot-based SecretRef resolution requires `secrets.resolve`.
</Note>

## Related

- [CLI reference](/cli)
- [Devices](/cli/devices)
- [Pairing](/cli/pairing)
