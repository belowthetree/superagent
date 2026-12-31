use serde::{Deserialize, Serialize};

pub const TASKBAR_LEDGER_SCHEMA_VERSION: u32 = 2;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModifiedTaskbarWindow {
    pub hwnd: u64,
    #[serde(default)]
    pub orig_layered: bool,
    #[serde(default)]
    pub orig_transparent: bool,
}

/// Persistent ledger stored at `userdata/.taskbar-takeover.json`.
/// Reads both legacy v1 (missing `schemaVersion` / `modifiedWindows`) and v2 entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskbarTakeoverLedger {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub prev_auto_hide_state: u32,
    #[serde(default)]
    pub auto_hide_changed_by_us: bool,
    #[serde(default)]
    pub taskbar_hidden_by_us: bool,
    #[serde(default)]
    pub modified_windows: Vec<ModifiedTaskbarWindow>,
    #[serde(default)]
    pub pid: u32,
    #[serde(default)]
    pub ts: u64,
}

fn default_schema_version() -> u32 {
    1
}

impl TaskbarTakeoverLedger {
    pub fn from_json_str(raw: &str) -> Option<Self> {
        let mut parsed: Self = serde_json::from_str(raw).ok()?;
        if !parsed.auto_hide_changed_by_us && !parsed.taskbar_hidden_by_us {
            return None;
        }
        if parsed.schema_version == 0 {
            parsed.schema_version = 1;
        }
        Some(parsed)
    }

    pub fn to_json_string(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskbarVisibilityDetail {
    pub hwnd_visible: bool,
    pub alpha: Option<u8>,
    pub click_through: bool,
    pub effectively_visible: bool,
}

#[inline]
pub const fn compute_effectively_visible(
    hwnd_visible: bool,
    alpha: Option<u8>,
    click_through: bool,
) -> bool {
    let transparent_passthrough = matches!(alpha, Some(0)) && click_through;
    hwnd_visible && !transparent_passthrough
}

impl TaskbarVisibilityDetail {
    pub const fn new(hwnd_visible: bool, alpha: Option<u8>, click_through: bool) -> Self {
        Self {
            hwnd_visible,
            alpha,
            click_through,
            effectively_visible: compute_effectively_visible(hwnd_visible, alpha, click_through),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_v1_and_v2_ledgers() {
        let v1 = r#"{"prevAutoHideState":0,"autoHideChangedByUs":true,"taskbarHiddenByUs":true,"pid":123,"ts":99}"#;
        let parsed_v1 = TaskbarTakeoverLedger::from_json_str(v1).unwrap();
        assert_eq!(parsed_v1.schema_version, 1);
        assert!(parsed_v1.modified_windows.is_empty());
        assert!(parsed_v1.auto_hide_changed_by_us);

        let v2 = TaskbarTakeoverLedger {
            schema_version: TASKBAR_LEDGER_SCHEMA_VERSION,
            prev_auto_hide_state: 2,
            auto_hide_changed_by_us: true,
            taskbar_hidden_by_us: true,
            modified_windows: vec![ModifiedTaskbarWindow {
                hwnd: 0x1234,
                orig_layered: true,
                orig_transparent: false,
            }],
            pid: 456,
            ts: 1000,
        };
        let encoded = v2.to_json_string().unwrap();
        let decoded = TaskbarTakeoverLedger::from_json_str(&encoded).unwrap();
        assert_eq!(decoded, v2);
    }

    #[test]
    fn computes_effective_visibility_for_transparent_keepalive() {
        assert!(!compute_effectively_visible(true, Some(0), true));
        assert!(compute_effectively_visible(true, Some(0), false));
        assert!(compute_effectively_visible(true, Some(255), true));
        assert!(compute_effectively_visible(true, None, false));
        assert!(!compute_effectively_visible(false, Some(255), false));
    }
}
