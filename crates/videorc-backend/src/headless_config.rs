//! Minimal upstream-compatible headless/container configuration hooks.
//!
//! Formally specified and verified in `headless/formal/HeadlessSpec/HeadlessConfig.lean`:
//! - When `VIDEORC_HEADLESS` and `VIDEORC_PORT` are unset, behavior is identical
//!   to upstream (`127.0.0.1:0`, `headless = false`, desktop device watch enabled).
//! - The backend ALWAYS binds strictly to loopback `127.0.0.1` so internal admin,
//!   preview, and OAuth routes are never exposed off-loopback.
//! - Invalid or out-of-range `VIDEORC_PORT` values fall back cleanly to `0`.

use std::net::{Ipv4Addr, SocketAddrV4};

pub const HEADLESS_ENV: &str = "VIDEORC_HEADLESS";
pub const PORT_ENV: &str = "VIDEORC_PORT";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BackendBindConfig {
    pub port: u16,
    pub headless: bool,
    pub install_device_watch: bool,
}

impl BackendBindConfig {
    pub fn socket_addr(self) -> SocketAddrV4 {
        // Loopback invariant (HeadlessSpec.HeadlessConfig.always_binds_loopback):
        // never bind 0.0.0.0 directly in videorc-backend.
        SocketAddrV4::new(Ipv4Addr::LOCALHOST, self.port)
    }
}

/// Pure mirror of `HeadlessSpec.HeadlessConfig.parseHeadlessFlag`.
pub fn parse_headless_flag(value: Option<&str>) -> bool {
    matches!(
        value.map(str::trim),
        Some("1") | Some("true") | Some("TRUE") | Some("yes") | Some("YES")
    )
}

/// Pure mirror of `HeadlessSpec.HeadlessConfig.parseLoopbackPort`.
pub fn parse_loopback_port(value: Option<&str>) -> u16 {
    let Some(raw) = value.map(str::trim) else {
        return 0;
    };
    match raw.parse::<u16>() {
        Ok(port) if port > 0 => port,
        _ => 0,
    }
}

/// Pure mirror of `HeadlessSpec.HeadlessConfig.resolveBackendConfig`.
pub fn resolve_backend_config(
    headless_env: Option<&str>,
    port_env: Option<&str>,
) -> BackendBindConfig {
    let headless = parse_headless_flag(headless_env);
    BackendBindConfig {
        port: parse_loopback_port(port_env),
        headless,
        install_device_watch: !headless,
    }
}

pub fn from_env() -> BackendBindConfig {
    let headless = std::env::var(HEADLESS_ENV).ok();
    let port = std::env::var(PORT_ENV).ok();
    resolve_backend_config(headless.as_deref(), port.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_env_matches_upstream() {
        let cfg = resolve_backend_config(None, None);
        assert_eq!(cfg.port, 0);
        assert!(!cfg.headless);
        assert!(cfg.install_device_watch);
        assert_eq!(cfg.socket_addr(), SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0));
    }

    #[test]
    fn headless_mode_disables_device_watch_and_keeps_loopback() {
        let cfg = resolve_backend_config(Some("1"), Some("4780"));
        assert!(cfg.headless);
        assert!(!cfg.install_device_watch);
        assert_eq!(cfg.port, 4780);
        assert_eq!(*cfg.socket_addr().ip(), Ipv4Addr::LOCALHOST);
    }

    #[test]
    fn invalid_or_zero_port_falls_back_to_ephemeral() {
        assert_eq!(parse_loopback_port(Some("0")), 0);
        assert_eq!(parse_loopback_port(Some("70000")), 0);
        assert_eq!(parse_loopback_port(Some("abc")), 0);
        assert_eq!(parse_loopback_port(Some("")), 0);
        assert_eq!(parse_loopback_port(Some("4780")), 4780);
    }
}
