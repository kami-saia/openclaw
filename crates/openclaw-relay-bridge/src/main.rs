//! Relay access bridge: answers a self-hosted iroh-relay's access checks for Gateways that
//! cannot expose a loopback listener on the relay host.
//!
//! Each tenant Gateway's tunnel child dials this bridge through the relay (outbound HTTPS
//! only) on `openclaw/relay-access/1`. The bridge pins one Gateway endpoint id per tenant and
//! serves that tenant's access check on `127.0.0.1:<port>` with the same HTTP contract as the
//! Gateway's own route, so the access router fans out to it like to any other Gateway. Each
//! check is one bidirectional stream: 32 id bytes + finish out, 1 byte + finish back
//! (1 = admit). No live connection, an unpinned peer, or a slow answer all refuse.

mod config;
mod http;

use std::{
    net::SocketAddr,
    path::Path,
    str::FromStr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use iroh::{
    Endpoint, EndpointId, RelayMode, RelayUrl, SecretKey,
    endpoint::{Connection, QuicTransportConfig, VarInt, presets},
};

use crate::config::{Config, TenantConfig};

/// ALPN the tunnel child dials the bridge on.
pub const ALPN: &[u8] = b"openclaw/relay-access/1";
/// Budget for one check over the tunnel, under the access router's 1 s deadline.
const CHECK_TIMEOUT: Duration = Duration::from_millis(800);
/// An incoming connection that has not finished its handshake by then is dropped.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Handshakes in flight: beyond this, new connections are refused unanswered.
const MAX_HANDSHAKES: usize = 32;
const CLOSE_NOT_PINNED: u32 = 1;
const CLOSE_REPLACED: u32 = 2;
const CLOSE_SHUTDOWN: u32 = 0;
const STREAM_ABORT: u32 = 1;

/// One tenant: its pinned Gateway and the newest connection that Gateway opened.
pub struct Tenant {
    pub name: String,
    pub gateway: EndpointId,
    pub port: u16,
    slot: Mutex<Option<(u64, Connection)>>,
}

/// Shared bridge state: its own id, the tenants and the connection generation counter.
pub struct Bridge {
    pub own: EndpointId,
    pub tenants: Vec<Arc<Tenant>>,
    generation: AtomicU64,
}

impl Bridge {
    pub fn new(own: EndpointId, tenants: &[TenantConfig]) -> Arc<Self> {
        Arc::new(Self {
            own,
            tenants: tenants
                .iter()
                .map(|t| {
                    Arc::new(Tenant {
                        name: t.name.clone(),
                        gateway: t.gateway_id,
                        port: t.port,
                        slot: Mutex::new(None),
                    })
                })
                .collect(),
            generation: AtomicU64::new(0),
        })
    }

    /// Whether the relay may serve `id` for `tenant`: the bridge itself and the pinned
    /// Gateway always, anything else only if the tenant's Gateway says so in time.
    pub async fn admitted(&self, tenant: &Tenant, id: EndpointId) -> bool {
        if id == self.own || id == tenant.gateway {
            return true;
        }
        let conn = tenant
            .slot
            .lock()
            .expect("slot lock")
            .as_ref()
            .map(|(_, c)| c.clone());
        let Some(conn) = conn else {
            return false;
        };
        ask(&conn, &id).await.unwrap_or(false)
    }

    /// Handles one incoming connection: handshake under a deadline, pinned peers only, then
    /// holds the tenant slot until the connection ends. `handshake` is released once the peer
    /// is admitted: held connections are already bounded by the tenant slots.
    async fn serve_incoming(
        self: Arc<Self>,
        incoming: iroh::endpoint::Incoming,
        handshake: tokio::sync::OwnedSemaphorePermit,
    ) {
        let conn = match tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
            incoming
                .accept()
                .map_err(|e| e.to_string())?
                .await
                .map_err(|e| e.to_string())
        })
        .await
        {
            Ok(Ok(conn)) => conn,
            Ok(Err(error)) => {
                log(&format!("handshake failed: {error}"));
                return;
            }
            Err(_) => {
                log("handshake timed out");
                return;
            }
        };
        let peer = conn.remote_id();
        let tenant = self.tenants.iter().find(|t| t.gateway == peer).cloned();
        let Some(tenant) = tenant else {
            conn.close(VarInt::from_u32(CLOSE_NOT_PINNED), b"not pinned");
            log(&format!("refused unpinned peer {}", short(&peer)));
            return;
        };
        if conn.alpn() != ALPN {
            conn.close(VarInt::from_u32(CLOSE_NOT_PINNED), b"wrong alpn");
            return;
        }
        drop(handshake);
        let generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        let previous = tenant
            .slot
            .lock()
            .expect("slot lock")
            .replace((generation, conn.clone()));
        if let Some((_, old)) = previous {
            old.close(VarInt::from_u32(CLOSE_REPLACED), b"replaced");
        }
        log(&format!("tenant {} connected", tenant.name));
        let reason = conn.closed().await;
        let mut slot = tenant.slot.lock().expect("slot lock");
        if slot.as_ref().is_some_and(|(g, _)| *g == generation) {
            *slot = None;
            drop(slot);
            log(&format!("tenant {} disconnected: {reason}", tenant.name));
        }
    }
}

/// One check over the tenant connection. None when the stream fails or runs out of time.
async fn ask(conn: &Connection, id: &EndpointId) -> Option<bool> {
    let deadline = tokio::time::Instant::now() + CHECK_TIMEOUT;
    let (mut send, mut recv) = tokio::time::timeout_at(deadline, conn.open_bi())
        .await
        .ok()?
        .ok()?;
    let exchange = async {
        send.write_all(id.as_bytes()).await.ok()?;
        send.finish().ok()?;
        recv.read_to_end(1).await.ok()
    };
    match tokio::time::timeout_at(deadline, exchange).await {
        Ok(Some(answer)) => Some(answer.as_slice() == [1]),
        _ => {
            let _ = send.reset(VarInt::from_u32(STREAM_ABORT));
            let _ = recv.stop(VarInt::from_u32(STREAM_ABORT));
            None
        }
    }
}

/// Endpoint options: production is relay-only; tests bind loopback without a relay.
pub enum Transport {
    Relay(RelayUrl),
    #[cfg(test)]
    Loopback,
}

/// Binds the bridge endpoint: accepts only the bridge ALPN and lets no peer open streams.
pub async fn bind(key: SecretKey, transport: Transport) -> Result<Endpoint, String> {
    let transport_config = QuicTransportConfig::builder()
        .max_concurrent_bidi_streams(VarInt::from_u32(0))
        .max_concurrent_uni_streams(VarInt::from_u32(0))
        .build();
    let builder = Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        .transport_config(transport_config);
    let builder = match transport {
        // Relay only: no UDP sockets, so no direct-path candidates reach the dialing Gateway.
        Transport::Relay(url) => builder
            .relay_mode(RelayMode::custom([url]))
            .clear_ip_transports(),
        #[cfg(test)]
        Transport::Loopback => builder
            .relay_mode(RelayMode::Disabled)
            .bind_addr("127.0.0.1:0")
            .map_err(|e| e.to_string())?,
    };
    builder.bind().await.map_err(|e| e.to_string())
}

/// Accepts connections until the endpoint closes.
pub async fn accept_loop(bridge: Arc<Bridge>, endpoint: Endpoint) {
    let handshakes = Arc::new(tokio::sync::Semaphore::new(MAX_HANDSHAKES));
    while let Some(incoming) = endpoint.accept().await {
        let Ok(permit) = handshakes.clone().try_acquire_owned() else {
            incoming.refuse();
            continue;
        };
        tokio::spawn(bridge.clone().serve_incoming(incoming, permit));
    }
}

/// Reads the secret key, or creates it (mode 0600, never overwritten) when `create` is set.
fn load_key(path: &Path, create: bool) -> Result<SecretKey, String> {
    use std::{
        io::Write,
        os::unix::fs::{OpenOptionsExt, PermissionsExt},
    };
    // One open, no symlinks; permissions come from the opened file, not a second path lookup.
    let opened = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc_o_nofollow())
        .open(path);
    match opened {
        Ok(file) => {
            use std::io::Read;
            let meta = file.metadata().map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.permissions().mode() & 0o077 != 0 {
                return Err(format!(
                    "{} must be a regular file not readable by group or others",
                    path.display()
                ));
            }
            let mut text = String::new();
            file.take(256)
                .read_to_string(&mut text)
                .map_err(|e| format!("{}: {e}", path.display()))?;
            SecretKey::from_str(text.trim()).map_err(|e| format!("{}: {e}", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && create => {
            let key = SecretKey::generate();
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .custom_flags(libc_o_nofollow())
                .mode(0o600)
                .open(path)
                .map_err(|e| format!("{}: {e}", path.display()))?;
            writeln!(file, "{}", hex(&key.to_bytes())).map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            Ok(key)
        }
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

/// `O_NOFOLLOW` on Linux (the only supported host) without pulling in the libc crate.
const fn libc_o_nofollow() -> i32 {
    0o400000
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn short(id: &EndpointId) -> String {
    id.to_string()[..12].to_owned()
}

pub fn log(message: &str) {
    eprintln!("{message}");
}

fn usage() -> ! {
    eprintln!("usage: openclaw-relay-bridge --config <path> [--check | --print-id]");
    std::process::exit(2);
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (path, mode) = match args.as_slice() {
        [flag, path] if flag == "--config" => (path, None),
        [flag, path, mode] if flag == "--config" => (path, Some(mode.as_str())),
        _ => usage(),
    };
    let config = match Config::load(Path::new(path)) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("config: {error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = run(config, mode).await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

async fn run(config: Config, mode: Option<&str>) -> Result<(), String> {
    match mode {
        Some("--check") => {
            println!("config ok: {} tenant(s)", config.tenants.len());
            return Ok(());
        }
        Some("--print-id") => {
            let key = load_key(&config.key_path, true)?;
            println!("iroh:{}", key.public());
            return Ok(());
        }
        Some(_) => usage(),
        None => {}
    }
    let key = load_key(&config.key_path, false)?;
    let bridge = Bridge::new(key.public(), &config.tenants);
    // Listeners first: the relay asks about the bridge's own id when it connects.
    let mut listeners = Vec::new();
    for tenant in &bridge.tenants {
        let addr = SocketAddr::from(([127, 0, 0, 1], tenant.port));
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .map_err(|e| format!("bind {addr}: {e}"))?;
        listeners.push(tokio::spawn(http::serve(
            listener,
            bridge.clone(),
            tenant.clone(),
        )));
    }
    let endpoint = bind(key, Transport::Relay(config.relay_url.clone())).await?;
    log(&format!(
        "bridge iroh:{} via {}; tenants={}",
        bridge.own,
        config.relay_url,
        bridge
            .tenants
            .iter()
            .map(|t| t.name.as_str())
            .collect::<Vec<_>>()
            .join(",")
    ));
    let accept = tokio::spawn(accept_loop(bridge.clone(), endpoint.clone()));
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| e.to_string())?;
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    for tenant in &bridge.tenants {
        if let Some((_, conn)) = tenant.slot.lock().expect("slot lock").take() {
            conn.close(VarInt::from_u32(CLOSE_SHUTDOWN), b"shutdown");
        }
    }
    endpoint.close().await;
    accept.abort();
    for listener in listeners {
        listener.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests;
