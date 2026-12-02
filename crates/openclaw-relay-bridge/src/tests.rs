use std::{sync::Arc, time::Duration};

use iroh::{Endpoint, EndpointAddr, SecretKey, endpoint::presets};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

use crate::{
    ALPN, Bridge, Transport, accept_loop, bind,
    config::{Config, TenantConfig, parse_endpoint_id, parse_hex32},
    hex,
    http::{self, PATH, Request, parse_request},
};

fn key() -> SecretKey {
    SecretKey::generate()
}

fn id_hex(key: &SecretKey) -> String {
    hex(key.public().as_bytes())
}

// ---- config ----

fn config_text(tenants: &str) -> String {
    format!(
        "key_path = \"/var/lib/openclaw-relay-bridge/key\"\n\
         relay_url = \"https://relay.example.com/\"\n{tenants}"
    )
}

#[test]
fn config_accepts_valid_tenants() {
    let (a, b) = (key(), key());
    let text = config_text(&format!(
        "[[tenants]]\nname = \"corpo\"\ngateway_id = \"iroh:{}\"\nport = 18801\n\
         [[tenants]]\nname = \"other_1\"\ngateway_id = \"{}\"\nport = 18802\n",
        id_hex(&a),
        id_hex(&b)
    ));
    let config = Config::parse(&text).expect("valid");
    assert_eq!(config.tenants.len(), 2);
    assert_eq!(config.tenants[0].gateway_id, a.public());
    assert_eq!(config.tenants[1].port, 18802);
}

#[test]
fn config_rejects_bad_input() {
    let a = key();
    let tenant = |name: &str, id: &str, port: u16| {
        format!("[[tenants]]\nname = \"{name}\"\ngateway_id = \"{id}\"\nport = {port}\n")
    };
    let good = id_hex(&a);
    let cases = [
        config_text(""),
        config_text(&tenant("corpo", &good.to_uppercase(), 18801)),
        config_text(&tenant("corpo", &good[..62], 18801)),
        config_text(&tenant("cor po", &good, 18801)),
        config_text(&tenant("corpo", &good, 0)),
        config_text(&format!(
            "{}{}",
            tenant("a", &good, 1),
            tenant("b", &good, 2)
        )),
        config_text(&format!(
            "{}{}",
            tenant("a", &good, 1),
            tenant("a", &id_hex(&key()), 2)
        )),
        config_text(&format!(
            "{}{}",
            tenant("a", &good, 1),
            tenant("b", &id_hex(&key()), 1)
        )),
        config_text(&format!("{}extra = 1\n", tenant("a", &good, 1))),
        format!(
            "key_path = \"relative/key\"\nrelay_url = \"https://r.example.com/\"\n{}",
            tenant("a", &good, 1)
        ),
        format!(
            "key_path = \"/k\"\nrelay_url = \"http://r.example.com/\"\n{}",
            tenant("a", &good, 1)
        ),
    ];
    for case in cases {
        assert!(Config::parse(&case).is_err(), "accepted: {case}");
    }
}

#[test]
fn hex_parsing_is_strict() {
    assert!(parse_hex32(&"ab".repeat(32)).is_some());
    assert!(parse_hex32(&"AB".repeat(32)).is_none());
    assert!(parse_hex32(&"ab".repeat(31)).is_none());
    assert!(parse_hex32(&format!("{}zz", "ab".repeat(31))).is_none());
    let a = key();
    assert_eq!(
        parse_endpoint_id(&format!("iroh:{}", id_hex(&a))),
        Some(a.public())
    );
    assert!(parse_endpoint_id(&format!("node:{}", id_hex(&a))).is_none());
}

// ---- request parsing ----

fn head(lines: &[&str]) -> Vec<u8> {
    format!("{}\r\n\r\n", lines.join("\r\n")).into_bytes()
}

#[test]
fn parse_request_contract() {
    let a = key();
    let line = format!("POST {PATH} HTTP/1.1");
    let id = format!("X-Iroh-Endpoint-Id: {}", id_hex(&a));
    assert_eq!(
        parse_request(&head(&[&line, "Host: x", &id])),
        Request::Check(a.public())
    );
    assert_eq!(
        parse_request(&head(&[&line, &id, "Content-Length: 0"])),
        Request::Check(a.public())
    );
    assert_eq!(
        parse_request(&head(&[&format!("GET {PATH} HTTP/1.1"), &id])),
        Request::NotFound
    );
    assert_eq!(
        parse_request(&head(&["POST /other HTTP/1.1", &id])),
        Request::NotFound
    );
    assert_eq!(parse_request(&head(&[&line])), Request::Refuse);
    assert_eq!(parse_request(&head(&[&line, &id, &id])), Request::Refuse);
    assert_eq!(
        parse_request(&head(&[&line, &id, "Content-Length: 4"])),
        Request::Refuse
    );
    assert_eq!(
        parse_request(&head(&[&line, &id, "Transfer-Encoding: chunked"])),
        Request::Refuse
    );
    assert_eq!(
        parse_request(&head(&[&line, &id, "bad header"])),
        Request::Refuse
    );
    assert_eq!(
        parse_request(&head(&[
            &line,
            &format!("X-Iroh-Endpoint-Id: {}", id_hex(&a).to_uppercase())
        ])),
        Request::Refuse
    );
}

// ---- end to end over loopback ----

struct Harness {
    bridge: Arc<Bridge>,
    endpoint: Endpoint,
    gateway_key: SecretKey,
    port: u16,
}

async fn harness() -> Harness {
    let bridge_key = key();
    let gateway_key = key();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let tenants = [TenantConfig {
        name: "corpo".into(),
        gateway_id: gateway_key.public(),
        port,
    }];
    let bridge = Bridge::new(bridge_key.public(), &tenants);
    tokio::spawn(http::serve(
        listener,
        bridge.clone(),
        bridge.tenants[0].clone(),
    ));
    let endpoint = bind(bridge_key, Transport::Loopback).await.unwrap();
    tokio::spawn(accept_loop(bridge.clone(), endpoint.clone()));
    Harness {
        bridge,
        endpoint,
        gateway_key,
        port,
    }
}

async fn loopback_client(key: SecretKey) -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .relay_mode(iroh::RelayMode::Disabled)
        .bind_addr("127.0.0.1:0")
        .unwrap()
        .bind()
        .await
        .unwrap()
}

fn bridge_addr(h: &Harness) -> EndpointAddr {
    h.endpoint.addr()
}

/// Plays the tunnel child: answers each check with `answer(id)`.
fn serve_checks(
    conn: iroh::endpoint::Connection,
    answer: impl Fn(&[u8]) -> Option<u8> + Send + 'static,
) {
    tokio::spawn(async move {
        while let Ok((mut send, mut recv)) = conn.accept_bi().await {
            let Ok(id) = recv.read_to_end(32).await else {
                continue;
            };
            match answer(&id) {
                Some(byte) => {
                    let _ = send.write_all(&[byte]).await;
                    let _ = send.finish();
                }
                None => {
                    // Simulate a hung child: hold the stream open past the deadline.
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        drop(send);
                    });
                }
            }
        }
    });
}

async fn check(port: u16, id: &str) -> String {
    let mut socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("POST {PATH} HTTP/1.1\r\nHost: x\r\nX-Iroh-Endpoint-Id: {id}\r\n\r\n");
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    tokio::time::timeout(Duration::from_secs(3), socket.read_to_string(&mut response))
        .await
        .expect("response in time")
        .unwrap();
    response
}

fn is_allow(response: &str) -> bool {
    response.starts_with("HTTP/1.1 200 ")
        && response.contains("Content-Length: 4\r\n")
        && response.contains("Connection: close\r\n")
        && response.ends_with("\r\n\r\ntrue")
}

fn is_deny(response: &str) -> bool {
    response.starts_with("HTTP/1.1 403 ") && response.ends_with("\r\n\r\nfalse")
}

async fn wait_connected(h: &Harness) {
    for _ in 0..100 {
        if h.bridge.tenants[0].slot.lock().unwrap().is_some() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("tenant never connected");
}

#[tokio::test(flavor = "multi_thread")]
async fn admits_via_live_tenant_and_fails_closed() {
    let h = harness().await;
    let phone = key();
    let stranger = key();

    // Own id and pinned gateway are admitted without any connection.
    assert!(is_allow(&check(h.port, &id_hex(&h.gateway_key)).await));
    assert!(is_allow(
        &check(h.port, &hex(h.bridge.own.as_bytes())).await
    ));
    // Anything else fails closed while the tenant is offline.
    assert!(is_deny(&check(h.port, &id_hex(&phone)).await));

    let client = loopback_client(h.gateway_key.clone()).await;
    let conn = client.connect(bridge_addr(&h), ALPN).await.unwrap();
    let phone_bytes = *phone.public().as_bytes();
    serve_checks(conn.clone(), move |id| Some(u8::from(id == phone_bytes)));
    wait_connected(&h).await;

    assert!(is_allow(&check(h.port, &id_hex(&phone)).await));
    assert!(is_deny(&check(h.port, &id_hex(&stranger)).await));

    // Tenant goes away: back to fail closed.
    conn.close(0u32.into(), b"bye");
    client.close().await;
    for _ in 0..100 {
        if h.bridge.tenants[0].slot.lock().unwrap().is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(is_deny(&check(h.port, &id_hex(&phone)).await));
}

#[tokio::test(flavor = "multi_thread")]
async fn hung_tenant_answer_is_denied_in_time() {
    let h = harness().await;
    let client = loopback_client(h.gateway_key.clone()).await;
    let conn = client.connect(bridge_addr(&h), ALPN).await.unwrap();
    serve_checks(conn, |_| None);
    wait_connected(&h).await;
    let started = std::time::Instant::now();
    assert!(is_deny(&check(h.port, &id_hex(&key())).await));
    assert!(
        started.elapsed() < Duration::from_millis(1000),
        "{:?}",
        started.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn wrong_answer_bytes_are_denied() {
    let h = harness().await;
    let client = loopback_client(h.gateway_key.clone()).await;
    let conn = client.connect(bridge_addr(&h), ALPN).await.unwrap();
    serve_checks(conn, |_| Some(2));
    wait_connected(&h).await;
    assert!(is_deny(&check(h.port, &id_hex(&key())).await));
}

#[tokio::test(flavor = "multi_thread")]
async fn unpinned_peer_is_refused() {
    let h = harness().await;
    let intruder_key = key();
    let intruder = loopback_client(intruder_key.clone()).await;
    let conn = intruder.connect(bridge_addr(&h), ALPN).await.unwrap();
    // Even if it answers "admit", it never holds the slot.
    let intruder_bytes = *intruder_key.public().as_bytes();
    serve_checks(conn.clone(), move |_| Some(1));
    let reason = tokio::time::timeout(Duration::from_secs(3), conn.closed())
        .await
        .unwrap();
    assert!(reason.to_string().contains("not pinned") || format!("{reason:?}").contains("1"));
    assert!(h.bridge.tenants[0].slot.lock().unwrap().is_none());
    assert!(is_deny(&check(h.port, &hex(&intruder_bytes)).await));
}

#[tokio::test(flavor = "multi_thread")]
async fn reconnect_replaces_old_connection() {
    let h = harness().await;
    let phone = key();
    let phone_bytes = *phone.public().as_bytes();

    let first = loopback_client(h.gateway_key.clone()).await;
    let old = first.connect(bridge_addr(&h), ALPN).await.unwrap();
    serve_checks(old.clone(), |_| Some(0));
    wait_connected(&h).await;
    assert!(is_deny(&check(h.port, &id_hex(&phone)).await));

    let second = loopback_client(h.gateway_key.clone()).await;
    let new = second.connect(bridge_addr(&h), ALPN).await.unwrap();
    serve_checks(new.clone(), move |id| Some(u8::from(id == phone_bytes)));

    // The old one is closed by the bridge as replaced; the new one serves checks.
    tokio::time::timeout(Duration::from_secs(3), old.closed())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(is_allow(&check(h.port, &id_hex(&phone)).await));
    assert!(new.close_reason().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn http_listener_contract() {
    let h = harness().await;
    let raw = |payload: String| async move {
        let mut socket = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
        socket.write_all(payload.as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = tokio::time::timeout(Duration::from_secs(3), socket.read_to_string(&mut out)).await;
        out
    };
    let gw = id_hex(&h.gateway_key);
    assert!(
        raw(format!(
            "GET / HTTP/1.1\r\nX-Iroh-Endpoint-Id: {gw}\r\n\r\n"
        ))
        .await
        .starts_with("HTTP/1.1 404 ")
    );
    // Body bytes after the head are never allowed, even for an id that would pass.
    assert_eq!(
        raw(format!(
            "POST {PATH} HTTP/1.1\r\nX-Iroh-Endpoint-Id: {gw}\r\nContent-Length: 4\r\n\r\ntrue"
        ))
        .await,
        ""
    );
    assert!(is_deny(
        &raw(format!(
            "POST {PATH} HTTP/1.1\r\nX-Iroh-Endpoint-Id: {gw}\r\nContent-Length: 4\r\n\r\n"
        ))
        .await
    ));
    assert!(is_deny(&raw(format!("POST {PATH} HTTP/1.1\r\n\r\n")).await));
    // A slow client gets dropped after the read timeout without an answer.
    assert_eq!(raw(format!("POST {PATH} HTTP/1.1\r\n")).await, "");
}

#[test]
fn key_file_refuses_symlinks_and_loose_permissions() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = std::env::temp_dir().join(format!("relay-bridge-key-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("bridge.key");
    let created = crate::load_key(&path, true).unwrap();
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        crate::load_key(&path, false).unwrap().public(),
        created.public()
    );
    let link = dir.join("link.key");
    symlink(&path, &link).unwrap();
    assert!(crate::load_key(&link, false).is_err());
    assert!(crate::load_key(&link, true).is_err());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
    assert!(crate::load_key(&path, false).is_err());
    std::fs::remove_dir_all(&dir).unwrap();
}
