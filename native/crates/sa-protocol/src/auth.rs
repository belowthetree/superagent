use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;
pub const PIPE_PREFIX: &str = r"\\.\pipe\superagent-native-";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapConfig {
    pub protocol_version: u32,
    pub pipe_name: String,
    pub token: String,
    pub electron_pid: u32,
    pub userdata_dir: String,
    #[serde(default)]
    pub disable_shell_takeover: bool,
    #[serde(default)]
    pub disable_hooks: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloRequest {
    pub protocol_version: u32,
    pub token: String,
    pub pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloResponse {
    pub ok: bool,
    pub daemon_pid: u32,
    pub protocol_version: u32,
    pub has_shell_lock: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Constant-time byte comparison to prevent timing side-channels during token handshake.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn validate_pipe_name(pipe_name: &str) -> bool {
    if !pipe_name.starts_with(PIPE_PREFIX) {
        return false;
    }
    let suffix = &pipe_name[PIPE_PREFIX.len()..];
    if suffix.is_empty() || suffix.len() > 160 {
        return false;
    }
    suffix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_pipe_names_and_tokens() {
        assert!(validate_pipe_name(r"\\.\pipe\superagent-native-abc123-deadbeef"));
        assert!(!validate_pipe_name(r"\\.\pipe\other-name"));
        assert!(!validate_pipe_name(r"\\.\pipe\superagent-native-..\evil"));
        assert!(!validate_pipe_name(r"\\.\pipe\superagent-native-"));

        assert!(constant_time_eq(b"secret-token-123", b"secret-token-123"));
        assert!(!constant_time_eq(b"secret-token-123", b"secret-token-124"));
        assert!(!constant_time_eq(b"short", b"longer"));
    }

    #[test]
    fn parses_bootstrap_config_json() {
        let raw = r#"{"protocolVersion":1,"pipeName":"\\\\.\\pipe\\superagent-native-h1-n1","token":"abc","electronPid":999,"userdataDir":"C:\\data","disableShellTakeover":true}"#;
        let cfg: BootstrapConfig = serde_json::from_str(raw).unwrap();
        assert_eq!(cfg.protocol_version, 1);
        assert_eq!(cfg.electron_pid, 999);
        assert!(cfg.disable_shell_takeover);
        assert!(!cfg.disable_hooks);
    }
}
