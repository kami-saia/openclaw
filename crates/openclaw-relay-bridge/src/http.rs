//! Loopback access-check listener, one per tenant. Same contract as the Gateway route:
//! `POST /__openclaw__/paired-tunnel/relay-access` with `X-Iroh-Endpoint-Id: <64 hex>` and no
//! body; answers `200 true` or `403 false` with Content-Length and `Connection: close`.

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use iroh::EndpointId;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

use crate::{Bridge, Tenant, config::parse_hex32};

pub const PATH: &str = "/__openclaw__/paired-tunnel/relay-access";
const HEADER_LIMIT: usize = 8192;
const READ_TIMEOUT: Duration = Duration::from_secs(1);
const WRITE_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_INFLIGHT: usize = 64;

pub async fn serve(listener: TcpListener, bridge: Arc<Bridge>, tenant: Arc<Tenant>) {
    let inflight = Arc::new(AtomicUsize::new(0));
    loop {
        let Ok((socket, _)) = listener.accept().await else {
            continue;
        };
        // Reject instead of queueing, like the access router.
        if inflight.fetch_add(1, Ordering::AcqRel) >= MAX_INFLIGHT {
            inflight.fetch_sub(1, Ordering::AcqRel);
            drop(socket);
            continue;
        }
        let (bridge, tenant, inflight) = (bridge.clone(), tenant.clone(), inflight.clone());
        tokio::spawn(async move {
            handle(socket, &bridge, &tenant).await;
            inflight.fetch_sub(1, Ordering::AcqRel);
        });
    }
}

/// What a request asks for, decided from its head alone.
#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    Check(EndpointId),
    Refuse,
    NotFound,
}

async fn handle(mut socket: TcpStream, bridge: &Bridge, tenant: &Tenant) {
    let request = match tokio::time::timeout(READ_TIMEOUT, read_head(&mut socket)).await {
        Ok(Some(head)) => parse_request(&head),
        _ => return,
    };
    let allowed = match request {
        Request::NotFound => {
            respond(&mut socket, "404 Not Found", "not found").await;
            return;
        }
        Request::Refuse => false,
        Request::Check(id) => {
            // Abandon the check when the caller goes away; any further byte also ends it.
            let mut probe = [0u8; 1];
            tokio::select! {
                allowed = bridge.admitted(tenant, id) => allowed,
                _ = socket.read(&mut probe) => return,
            }
        }
    };
    if allowed {
        respond(&mut socket, "200 OK", "true").await;
    } else {
        respond(&mut socket, "403 Forbidden", "false").await;
    }
}

async fn respond(socket: &mut TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\
         Connection: close\r\nCache-Control: no-store\r\n\r\n{body}",
        body.len()
    );
    let _ = tokio::time::timeout(WRITE_TIMEOUT, async {
        socket.write_all(response.as_bytes()).await?;
        socket.shutdown().await
    })
    .await;
}

/// Reads up to the end of the header block; None past the limit or on early EOF.
async fn read_head(socket: &mut TcpStream) -> Option<Vec<u8>> {
    let mut head = Vec::with_capacity(512);
    let mut buf = [0u8; 1024];
    loop {
        let n = socket.read(&mut buf).await.ok()?;
        if n == 0 {
            return None;
        }
        head.extend_from_slice(&buf[..n]);
        if let Some(end) = head.windows(4).position(|w| w == b"\r\n\r\n") {
            // Bytes past the head mean a body or pipelining: neither is allowed.
            return (end + 4 == head.len()).then_some(head);
        }
        if head.len() > HEADER_LIMIT {
            return None;
        }
    }
}

pub fn parse_request(head: &[u8]) -> Request {
    let Ok(text) = std::str::from_utf8(head) else {
        return Request::Refuse;
    };
    let Some(text) = text.strip_suffix("\r\n\r\n") else {
        return Request::Refuse;
    };
    let mut lines = text.split("\r\n");
    let line = lines.next().unwrap_or_default();
    if line != format!("POST {PATH} HTTP/1.1") && line != format!("POST {PATH} HTTP/1.0") {
        return Request::NotFound;
    }
    let mut headers = HashMap::new();
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            return Request::Refuse;
        };
        let token = !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b));
        if !token
            || headers
                .insert(name.to_ascii_lowercase(), value.trim())
                .is_some()
        {
            return Request::Refuse;
        }
    }
    if headers.contains_key("transfer-encoding")
        || headers.get("content-length").is_some_and(|v| *v != "0")
    {
        return Request::Refuse;
    }
    headers
        .get("x-iroh-endpoint-id")
        .and_then(|v| parse_hex32(v))
        .and_then(|bytes| EndpointId::from_bytes(&bytes).ok())
        .map_or(Request::Refuse, Request::Check)
}
