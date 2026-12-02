---
summary: "Share an iroh relay across paired-tunnel Gateways with bounded union admission and isolated SSH forwards"
read_when:
  - Sharing a self-hosted paired-tunnel relay between Gateways
  - Deploying or migrating the relay admission router
  - Adding a Gateway to a shared relay
title: "Shared paired-tunnel relay"
---

# Shared paired-tunnel relay

One iroh relay can serve multiple independent Gateways without copying their pairing databases. Keep each Gateway authoritative for its own admitted keys; a small Python router asks all of them and admits an endpoint when **any** Gateway answers exactly `200 true`.

This is an operator deployment guide, not evidence of a production deployment. The production iroh integration and the second development box still require end-to-end testing.

## Design and trust boundary

```text
iroh-relay access.http
  -> 127.0.0.1:18800 (Python admission router)
     -> 127.0.0.1:18799 (personal Gateway SSH remote forward)
        -> personal host 127.0.0.1:18798 (access-only listener)
     -> 127.0.0.1:18801 (second Gateway SSH remote forward)
        -> second host 127.0.0.1:18798 (access-only listener)
```

The router uses Python 3.11+ standard-library `asyncio` and `tomllib`; Ubuntu's Python 3.12 needs no pip packages, Node runtime, or OpenClaw checkout on the relay VM. Deploy only the router, TOML configuration, and systemd unit from `scripts/paired-tunnel-relay/`. This belongs in deployment tooling rather than the Gateway runtime: it runs next to iroh, while `src/gateway/paired-tunnel/service.ts` remains the admission-state owner. No bearer credential is required: SSH authenticates each dedicated callback forward, or, for Gateways without SSH egress, the relay access bridge pins each Gateway's endpoint key (`gateway.pairedTunnel.relayAccessBridge`).

The iroh-relay 1.4.1 `HttpAccess` implementation sends one endpoint ID, not a destination Gateway, to one configured URL. Its `SharedTokenAccess` alternative checks a static client bearer instead of pairing state. OpenClaw's existing remote-access architecture in [experimental features](/concepts/experimental-features#openclaw-id-remote-access) already separates relay transport from Gateway authentication; this router uses that existing HTTP seam rather than introducing a second admission registry.

- Bind is hardcoded to `127.0.0.1`; do not publish admission ports through a firewall or reverse proxy.
- All configured Gateway checks run concurrently under one deadline. First exact `200 true` wins and cancels outstanding checks. Errors, invalid replies, timeout, and overload fail closed.
- `max_inflight` bounds concurrent admission requests; HTTP parsing and response sizes are bounded as well. Keep the existing iroh connection and bandwidth limits.
- `gateway_max_inflight` (default 8) bounds open checks per Gateway. A Gateway at its cap answers deny at once instead of queueing, so a slow or stalled Gateway cannot fill `max_inflight` and lock out the others. `gateway_max_inflight` times the number of Gateways must stay below `max_inflight`; `--check` rejects anything else.
- There is no admission cache or pushed key database. Configuration is static: restart the router after editing its TOML.
- An offline personal Gateway does not block the second Gateway from answering. A router outage denies all **new** relay admissions; access checks do not retroactively disconnect existing relay sockets.

### Union admission is not a destination ACL

The access callback authorizes an endpoint to use the relay, not a particular source/destination pair. A client paired only with Gateway A can use the relay, but must still pass Gateway B's cryptographic peer admission and device/bootstrap token binding to reach B. The Gateway's own endpoint, paired device keys with an unrevoked token, and live setup-code keys are admitted; consumed setup-code keys have a short handshake grace period.

Each participating Gateway is trusted to spend the shared relay's bandwidth budget: an already allowed Gateway can admit arbitrary clients of its own. Preserve TLS and receive limits; do not treat this design as hostile-tenant metering. The relay root/admin is trusted and can replace the router, keys, or callbacks. Payload traffic remains end-to-end encrypted.

### Alternatives

- **One callback per relay:** simplest for one Gateway, but a dead personal host denies the second host too if its callback is the sole authority.
- **Shared token admission:** simpler central secret, but loses pairing-driven revocation and requires distributing another credential to clients. It does not preserve the current client flow.
- **Push admitted-key sets to the VM:** creates duplicate, potentially stale authorization state and needs reconciliation and expiry handling.
- **Custom Rust relay:** unnecessary relay fork and build/deployment cost when the existing HTTP callback already supplies the required seam.
- **Separate relays:** stronger budget and failure isolation, at the cost of operating another relay. Use this for mutually untrusted operators.

## Local verification

From the source checkout:

```sh
python3 -m unittest discover -s scripts/paired-tunnel-relay -v
python3 scripts/paired-tunnel-relay/router.py --config scripts/paired-tunnel-relay/example.toml --check
```

The tests exercise real loopback sockets: union admission, live removal without caching, a hung backend with a healthy peer, total deadline failure, strict response parsing, invalid headers, overload, and configuration isolation. Gateway listener tests remain in `src/gateway/paired-tunnel/relay-access-listener.test.ts`. These checks do not replace the real-client acceptance below.

## Deployment inputs and backups

Use placeholders below for your environment. `relay.example.com` is the SSH host, `https://relay.example.com` the existing HTTPS relay URL, and `relay-admin` an existing administrator account. Do not copy private hostnames, addresses, or keys into this guide.

On the VM, discover the actual iroh unit and config path before changing anything:

```sh
systemctl list-unit-files '*iroh*'
sudo systemctl cat <iroh-unit>
sudo ss -ltnp
python3 --version
```

In the examples, set `IROH_CONFIG` to the config found in `ExecStart`, and `IROH_UNIT` to the existing unit name. Keep the current admin SSH session open throughout SSH changes and verify a second admin session before closing it.

```sh
IROH_CONFIG=/path/to/existing/iroh-relay.toml
IROH_UNIT=existing-iroh-relay.service
BACKUP=/root/paired-tunnel-relay-backup-$(date -u +%Y%m%dT%H%M%SZ)
sudo install -d -m 0700 "$BACKUP"
sudo cp -a "$IROH_CONFIG" "$BACKUP/iroh-relay.toml"
sudo cp -a /etc/ssh/sshd_config "$BACKUP/sshd_config"
sudo cp -a /etc/ssh/sshd_config.d "$BACKUP/sshd_config.d"
sudo systemctl cat "$IROH_UNIT" | sudo tee "$BACKUP/iroh-unit.txt" >/dev/null
```

Also back up any existing router config, unit, script, and affected accounts' `authorized_keys` before replacing them. Record the backup path and original enabled/active states. Edit existing configs narrowly; never replace the whole iroh or SSH configuration with these snippets. Preserve existing TLS certificates, bind addresses, limits, administrator access, and unrelated `Match` rules.

## Isolate each Gateway's SSH forward

Do this **before** admitting a second operator. Give each Gateway a dedicated Unix account and its own SSH key: for example `relay-personal` owns port `18799`, and `relay-second` owns port `18801`. Do not reuse the personal key or grant either account sudo, a shell, or access to the other's keys.

For new accounts on Ubuntu, the relay administrator can create password-disabled, non-login users, then install the public keys received from their respective operators:

```sh
sudo adduser --disabled-password --gecos '' --shell /usr/sbin/nologin relay-personal
sudo adduser --disabled-password --gecos '' --shell /usr/sbin/nologin relay-second
sudo install -d -m 0700 -o relay-personal -g relay-personal /home/relay-personal/.ssh
sudo install -d -m 0700 -o relay-second -g relay-second /home/relay-second/.ssh
```

If accounts already exist, inspect them rather than running creation commands again. Install each account's own `authorized_keys` with owner matching the account and mode `0600`. The second account's line is:

```text
restrict,port-forwarding,permitlisten="127.0.0.1:18801" ssh-ed25519 <second-gateway-public-key> relay-second
```

The personal account uses the same restrictions with `18799` and its own public key. `restrict` alone disables forwarding: **retain `port-forwarding`** to re-enable it, then constrain remote listeners using `permitlisten` and sshd. Never install a private key on the VM.

Merge the following into the effective sshd configuration, using an appropriately ordered drop-in or existing policy file. A `Match` block continues until another `Match`; preserve surrounding scope and finish with `Match all` where needed.

```text
Match User relay-personal
    AllowTcpForwarding remote
    GatewayPorts no
    PermitListen 127.0.0.1:18799
    MaxSessions 0
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PasswordAuthentication no
    KbdInteractiveAuthentication no

Match User relay-second
    AllowTcpForwarding remote
    GatewayPorts no
    PermitListen 127.0.0.1:18801
    MaxSessions 0
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PasswordAuthentication no
    KbdInteractiveAuthentication no

Match all
```

`MaxSessions 0` rejects shell, command, and subsystem sessions while allowing forwarding. `AllowTcpForwarding remote` rejects local forwarding (`-L`/`-D`); `PermitListen` prevents one tenant binding the other's callback port. Together with no login sessions or other local execution access, this prevents tenants from hijacking another tenant's port. These accounts must not also have alternate unrestricted keys, group permissions, or another login/execution path. Root/admin remains trusted. Do not allow arbitrary remote listener ports, wildcard binds, or gateway shell access.

Validate both syntax and **effective** settings before reloading. Use the actual client host/address when testing any address-dependent existing rules:

```sh
sudo /usr/sbin/sshd -t
sudo /usr/sbin/sshd -T -C user=relay-personal,host=personal.example.com,addr=192.0.2.10 \
  | grep -E '^(allowtcpforwarding|gatewayports|permitlisten|maxsessions|allowagentforwarding|x11forwarding|permittunnel|passwordauthentication|kbdinteractiveauthentication) '
sudo /usr/sbin/sshd -T -C user=relay-second,host=second.example.com,addr=192.0.2.20 \
  | grep -E '^(allowtcpforwarding|gatewayports|permitlisten|maxsessions|allowagentforwarding|x11forwarding|permittunnel|passwordauthentication|kbdinteractiveauthentication) '
sudo systemctl reload ssh.service
```

Stop if either effective result differs from the intended restrictions; earlier matching settings can take precedence. Existing SSH transports can retain old permissions: after validation, reconnect both forwarding services so the restrictions actually apply. Confirm admin login still works, each account can bind only its assigned loopback port, and shell sessions and local forwards are denied. A failed `-L` channel is the relevant denial, not merely SSH starting with a local socket.

## Gateways without SSH: relay access bridge

A Gateway on a network that allows only outbound HTTPS (corporate devbox, no SSH egress) cannot hold a reverse forward. Run `crates/openclaw-relay-bridge` on the relay VM instead; the Gateway's tunnel child dials it through the relay itself:

```text
iroh-relay access.http -> 127.0.0.1:18800 (router)
  -> 127.0.0.1:18801 (bridge, tenant port)
     -> iroh connection over the relay, ALPN openclaw/relay-access/1
        -> second Gateway tunnel child (answers from its admitted set)
```

The bridge is relay-only (no direct IP paths). So is a Gateway with `relayAccessBridge` set: its tunnel binds no IP transports, so the relay host never learns that machine's local or NAT addresses, and its devices always connect through the relay. The bridge accepts exactly one Gateway per tenant: the endpoint id pinned in its TOML. Any other peer is closed with `not pinned` before touching tenant state, and a reconnect from the pinned Gateway replaces the old connection. Each check is one bi-stream (32-byte id in, one answer byte out) capped at 800 ms; no connection, an error, or a timeout answers deny. On loopback it serves the router's existing HTTP contract, so `router.py` and its TOML don't change: point the tenant's port at the bridge.

The bridge needs the relay itself to admit the Gateway's endpoint and the bridge's own id; the bridge admits both (pinned ids and itself) on its tenant port, so the union router lets them in.

Build on a machine with Rust (not on the relay VM), matching the VM's glibc, and copy only the binary:

```sh
cargo build --release --manifest-path crates/openclaw-relay-bridge/Cargo.toml
sudo install -m 0755 target/release/openclaw-relay-bridge /usr/local/bin/
sudo install -m 0644 crates/openclaw-relay-bridge/openclaw-relay-bridge.service /etc/systemd/system/
```

`/etc/openclaw-relay-bridge.toml` (see `openclaw-relay-bridge.example.toml`):

```toml
key_path = "/var/lib/openclaw-relay-bridge/key"
relay_url = "https://relay.example.com/"

[[tenants]]
name = "second"
gateway_id = "iroh:<64 hex from the second Gateway>"
port = 18801
```

```sh
openclaw-relay-bridge --config /etc/openclaw-relay-bridge.toml --check
sudo systemctl daemon-reload && sudo systemctl enable --now openclaw-relay-bridge
sudo journalctl -u openclaw-relay-bridge -n 5 -o cat   # first line: the bridge id
```

The unit runs under `DynamicUser` with `StateDirectory`; the key is created mode 0600 on first start and `ExecStartPre` prints the bridge id (`--print-id`). Give the Gateway operator the relay URL and that id. Until the real Gateway id exists, pin a placeholder whose secret you destroyed; the tenant stays fail-closed. Changing a pin needs `systemctl restart openclaw-relay-bridge`.

On the second Gateway:

```sh
openclaw config set gateway.pairedTunnel.relayUrl 'https://relay.example.com'
openclaw config set gateway.pairedTunnel.relayAccessBridge 'iroh:<bridge id>'
openclaw config set gateway.pairedTunnel.enabled true
```

Its tunnel id is the public half of `<state dir>/paired-tunnel/endpoint.key` (32 raw ed25519 seed bytes, created on first tunnel start); the setup code's `relay.pk` carries the same value. The log shows `relay access bridge connected: bridge=<fingerprint>` once pinned. Don't create an SSH account or forward for a bridge tenant.

## Prepare the second Gateway

This section is the SSH-forward path. For a Gateway with only outbound HTTPS, use the relay access bridge above instead.

On the second Gateway host, use its existing trusted fork checkout and standard pull/build workflow. Review the intended revision, preserve local work, install/build using that checkout's documented process, and deploy with its normal Gateway lifecycle. Do not clone or build OpenClaw on the low-memory relay VM. Check the actual served build, not just build success.

On deployment day, configure the second Gateway from its checkout using the CLI:

```sh
pnpm openclaw config set gateway.pairedTunnel.relayUrl 'https://relay.example.com'
pnpm openclaw config set gateway.pairedTunnel.relayAccessPort 18798
pnpm openclaw config set gateway.pairedTunnel.enabled true
```

These are existing keys, not a schema change. Changes hot-apply; `openclawId` cannot be enabled simultaneously. Verify the tunnel is on and the access-only listener is bound to `127.0.0.1:18798`. The personal Gateway can use the same local port because it is a different host. Never forward the full Gateway HTTP port as the remote callback.

Generate the second box's own ed25519 key **locally**, choosing a new filename and preserving existing SSH config and keys:

```sh
install -d -m 0700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/paired-relay-second -C relay-second
```

Choose key handling suitable for unattended service startup; an encrypted key requires an available agent. Send only the `.pub` file to the relay administrator for the restricted entry above. Verify the relay host key through a trusted channel, and populate `known_hosts` interactively before starting the service; do not disable host-key checking.

Create `~/.config/systemd/user/paired-tunnel-relay-forward.service` on the second box, replacing paths, account, and host:

```ini
[Unit]
Description=Paired tunnel relay admission reverse forward
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/usr/bin/ssh -NT -o BatchMode=yes -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=20 -o ServerAliveCountMax=3 -i /home/gateway-user/.ssh/paired-relay-second -R127.0.0.1:18801:127.0.0.1:18798 relay-second@relay.example.com
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now paired-tunnel-relay-forward.service
systemctl --user status paired-tunnel-relay-forward.service
journalctl --user -u paired-tunnel-relay-forward.service -n 50 --no-pager
```

For boot without an interactive login, arrange lingering for this user with the host administrator (`loginctl enable-linger gateway-user`). Keep the personal forward on `18799`, moving it to the dedicated restricted personal account if necessary. Neither forwarding service needs sudo on the relay.

## Install and smoke-test the router

From the reviewed source checkout, copy only these artifacts using an administrator account:

```sh
scp scripts/paired-tunnel-relay/router.py \
  scripts/paired-tunnel-relay/example.toml \
  scripts/paired-tunnel-relay/paired-tunnel-relay-access.service \
  relay-admin@relay.example.com:~/
```

On the VM, inspect the supplied unit. It runs `/opt/openclaw-relay-access/router.py` with `/etc/openclaw-relay-access.toml` under `DynamicUser=yes`: systemd allocates the unprivileged identity, so do not create a service account or install tenant SSH keys for it. The unit restricts networking to loopback and caps memory/tasks. Keep the script and config root-owned and readable by the dynamic user. No virtualenv or pip install is needed. The configuration is:

```toml
listen_port = 18800
timeout_ms = 1000
max_inflight = 32
gateway_max_inflight = 8

[[gateways]]
name = "personal"
port = 18799

[[gateways]]
name = "second"
port = 18801
```

Install at the supplied unit's paths:

```sh
sudo install -d -m 0755 /opt/openclaw-relay-access
sudo install -m 0644 router.py /opt/openclaw-relay-access/router.py
sudo install -m 0644 example.toml /etc/openclaw-relay-access.toml
# Edit /etc/openclaw-relay-access.toml to match the configuration above.
python3 -B /opt/openclaw-relay-access/router.py --config /etc/openclaw-relay-access.toml --check
sudo install -m 0644 paired-tunnel-relay-access.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/paired-tunnel-relay-access.service
sudo systemctl daemon-reload
sudo systemctl enable --now paired-tunnel-relay-access.service
sudo systemctl status paired-tunnel-relay-access.service
sudo journalctl -u paired-tunnel-relay-access.service -n 50 --no-pager
sudo ss -ltnp | grep -E ':(18799|18800|18801)\b'
```

Expected listeners are loopback only. No firewall opening is required for these ports. On updates, back up and replace the script/config, then restart this service; editing TOML does not reload it automatically.

### Admission checks before migration

Run checks **on the VM**. Obtain real endpoint IDs from the respective Gateway/device diagnostics: exactly 64 hexadecimal characters, without `iroh:`. Do not substitute an SSH public key or assume a device ID is the endpoint key. Set the unknown ID to a valid-shaped key confirmed absent from both Gateways.

```sh
PERSONAL_ENDPOINT_ID='<personal-only-endpoint-hex>'
SECOND_ENDPOINT_ID='<second-only-endpoint-hex>'
UNKNOWN_ENDPOINT_ID='<unadmitted-endpoint-hex>'
ACCESS_PATH=/__openclaw__/paired-tunnel/relay-access

curl -i --max-time 3 -X POST -H "x-iroh-endpoint-id: $PERSONAL_ENDPOINT_ID" "http://127.0.0.1:18799$ACCESS_PATH"
curl -i --max-time 3 -X POST -H "x-iroh-endpoint-id: $SECOND_ENDPOINT_ID" "http://127.0.0.1:18801$ACCESS_PATH"
curl -i --max-time 3 -X POST -H "x-iroh-endpoint-id: $PERSONAL_ENDPOINT_ID" "http://127.0.0.1:18800$ACCESS_PATH"
curl -i --max-time 3 -X POST -H "x-iroh-endpoint-id: $SECOND_ENDPOINT_ID" "http://127.0.0.1:18800$ACCESS_PATH"
curl -i --max-time 3 -X POST -H "x-iroh-endpoint-id: $UNKNOWN_ENDPOINT_ID" "http://127.0.0.1:18800$ACCESS_PATH"
# Cross-check against the wrong Gateway, not the union router:
curl -i --max-time 3 -X POST -H "x-iroh-endpoint-id: $SECOND_ENDPOINT_ID" "http://127.0.0.1:18799$ACCESS_PATH"
```

Expect `200 true` for each owner's direct check and both union checks; `403 false` for unknown and the wrong-Gateway direct check. A stopped Gateway's direct route may instead be unavailable or return `404`. Pause only the personal forwarding service and repeat the second union check: it must still allow within the configured deadline. Restore the personal forward and confirm recovery. Test router rejection on malformed input and bounded failure when neither backend answers, using the supplied router tests for overload/resource-bound coverage.

## Migrate iroh without replacing TLS or limits

The existing deployment points iroh at the personal forward on `127.0.0.1:18799`. Leave that forward in place. Only after router smoke tests pass, edit the existing iroh TOML to change **only** the access callback URL:

```toml
access.http = { url = "http://127.0.0.1:18800/__openclaw__/paired-tunnel/relay-access" }
```

This is dotted TOML syntax at the root; if the file already has an `[access]` table, edit its `http` entry in place instead of adding a duplicate. Preserve all TLS, certificate, listener, and limit settings, including any `[limits.client.rx]` cap. Inspect the diff against the backup. Use the installed iroh version's documented configuration validation if available, then apply using its supported lifecycle (restart if reload is not supported):

```sh
sudo systemctl restart "$IROH_UNIT"
sudo systemctl status "$IROH_UNIT"
sudo journalctl -u "$IROH_UNIT" -n 100 --no-pager
```

An iroh restart can interrupt existing relay sockets; schedule accordingly. This does not require restarting the personal Gateway. Inspect iroh logs for callback failures and confirm HTTPS remains healthy.

## End-to-end acceptance

Callback curls prove HTTP policy only. Before declaring deployment complete:

1. On each Gateway, generate a fresh setup QR/code and pair a real client through the production HTTPS iroh relay. Confirm bootstrap, device authentication, reconnect, and a real Gateway request.
2. Verify a client paired only with one Gateway cannot authenticate to the other, despite being admitted to the shared relay. Exercise the real transport, not just the callback.
3. Revoke a test device's last live token. After the owning Gateway processes the pairing update, the next access check must deny it **unless another participating Gateway also admits the same key**. Existing relay sockets need not be disconnected by the callback; verify Gateway authentication separately. Gateway admission resync failures can retain the previous set while retrying, so check Gateway logs before asserting revocation succeeded.
4. Check setup-code expiry and post-pair transition. The existing consumed-code handshake grace is not a router cache.
5. Stop the personal forward and establish a fresh second-Gateway connection. Restore it. Stop the router and verify fresh relay admissions fail closed; restore it and repeat successful pairing/reconnect.
6. Reboot/reconnect checks: confirm both forwarding services return, callback ports remain loopback-only, and the router/iroh services start as intended. Capture the deployed revision, unit/config paths, curl results, and actual client results without publishing endpoint IDs or private host details.

Until these checks run against the production iroh version and the second box, record those paths as **untested**, not deployed or verified.

## Rollback

Keep the original personal forward working until acceptance completes.

1. Restore the original iroh callback URL on `127.0.0.1:18799` from the saved config, preserving any unrelated changes made since the backup. Restart/reload iroh using its supported lifecycle, then verify personal admission and a real client connection. This removes the router dependency; the second Gateway is no longer admitted by the personal callback unless its key is independently allowed there.
2. Only after iroh is back on the original callback, stop/disable the new router service if no longer needed. For a router-only regression, restore the saved script/config/unit, run `daemon-reload` if the unit changed, restart, and repeat admission checks instead.
3. If SSH changes require rollback, restore only the affected directives/key entries. Run `sshd -t` and both effective `sshd -T -C ...` checks before reloading `ssh.service`; retain the admin session. Do not restore broader tenant permissions as an unnoticed side effect. Reconnect forwards and verify their assigned ports.
4. Stop/disable the second box's forwarding service and revert its three paired-tunnel settings from its recorded prior values if withdrawing that Gateway. Retain the new dedicated key/account until recovery is proven, then remove only explicitly retired resources.

Router removal alone while iroh still points at `18800` fails closed for everyone. Roll back the callback first.
