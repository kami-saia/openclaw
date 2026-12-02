//! Bridge config: the key file, the relay and the pinned tenants.

use std::{collections::HashSet, path::PathBuf, str::FromStr};

use iroh::{EndpointId, RelayUrl};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    key_path: PathBuf,
    relay_url: String,
    tenants: Vec<RawTenant>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawTenant {
    name: String,
    gateway_id: String,
    port: u16,
}

pub struct TenantConfig {
    pub name: String,
    pub gateway_id: EndpointId,
    pub port: u16,
}

pub struct Config {
    pub key_path: PathBuf,
    pub relay_url: RelayUrl,
    pub tenants: Vec<TenantConfig>,
}

impl Config {
    pub fn load(path: &std::path::Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Self::parse(&text)
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        let raw: RawConfig = toml::from_str(text).map_err(|e| e.to_string())?;
        if !raw.key_path.is_absolute() {
            return Err("key_path must be absolute".into());
        }
        if !raw.relay_url.starts_with("https://") {
            return Err("relay_url must be https".into());
        }
        let relay_url = RelayUrl::from_str(&raw.relay_url).map_err(|e| e.to_string())?;
        if raw.tenants.is_empty() {
            return Err("at least one tenant is required".into());
        }
        let (mut names, mut ids, mut ports) = (HashSet::new(), HashSet::new(), HashSet::new());
        let mut tenants = Vec::new();
        for t in raw.tenants {
            let valid_name = (1..=64).contains(&t.name.len())
                && t.name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
            if !valid_name {
                return Err(format!("invalid tenant name {:?}", t.name));
            }
            if t.port == 0 {
                return Err(format!("tenant {}: port must be nonzero", t.name));
            }
            let gateway_id = parse_endpoint_id(&t.gateway_id).ok_or_else(|| {
                format!(
                    "tenant {}: gateway_id must be iroh:<64 lowercase hex>",
                    t.name
                )
            })?;
            if !names.insert(t.name.clone()) || !ids.insert(gateway_id) || !ports.insert(t.port) {
                return Err("tenant names, gateway ids and ports must be unique".into());
            }
            tenants.push(TenantConfig {
                name: t.name,
                gateway_id,
                port: t.port,
            });
        }
        Ok(Self {
            key_path: raw.key_path,
            relay_url,
            tenants,
        })
    }
}

/// Parses `iroh:<hex>` or bare 64 lowercase hex into a valid ed25519 endpoint id.
pub fn parse_endpoint_id(value: &str) -> Option<EndpointId> {
    let hex = value.strip_prefix("iroh:").unwrap_or(value);
    let bytes = parse_hex32(hex)?;
    EndpointId::from_bytes(&bytes).ok()
}

/// Exactly 64 lowercase hex characters into 32 bytes.
pub fn parse_hex32(hex: &str) -> Option<[u8; 32]> {
    let raw = hex.as_bytes();
    if raw.len() != 64 {
        return None;
    }
    let nibble = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    let mut out = [0u8; 32];
    for (i, [hi, lo]) in raw.as_chunks::<2>().0.iter().enumerate() {
        out[i] = nibble(*hi)? << 4 | nibble(*lo)?;
    }
    Some(out)
}
