use sa_core::{KeyHookConfig, RectPx, TaskbarVisibilityDetail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcRequest {
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layout_epoch: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcErrorPayload {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventEnvelope {
    pub event: String,
    pub payload: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryChunkMeta {
    pub req_id: u32,
    pub blob_id: String,
    pub seq: u32,
    pub is_final: bool,
    pub total_bytes: u64,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskbarMirrorState {
    pub mode: String,
    pub taskbar_hidden: bool,
    pub auto_hide_active: bool,
    pub auto_hide_changed_by_us: bool,
    pub prev_auto_hide_state: u32,
    pub visibility: TaskbarVisibilityDetail,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBarMirrorEntry {
    pub display_id: String,
    pub rect_px: RectPx,
    pub managed_hwnd: String,
    pub external_hwnd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSyncSnapshot {
    pub snapshot_epoch: u64,
    pub has_shell_takeover_lock: bool,
    pub taskbar_state: TaskbarMirrorState,
    pub registered_app_bars: Vec<AppBarMirrorEntry>,
    pub tray_icons: Vec<Value>,
    pub tray_badges: Vec<Value>,
    pub tray_progress: Vec<Value>,
    pub windows_snapshot: Vec<Value>,
    pub foreground_hwnd: Option<String>,
    pub topmost_band_snapshot: Vec<Value>,
    pub work_areas: Vec<Value>,
    pub hook_config: KeyHookConfig,
    pub held_overlay_arms: Option<Value>,
    #[serde(default)]
    pub monitors: Vec<Value>,
    #[serde(default)]
    pub virtual_screen_bounds_px: Option<Value>,
    #[serde(default)]
    pub system_work_area_px: Option<Value>,
    #[serde(default)]
    pub fullscreen_by_display: serde_json::Map<String, Value>,
    #[serde(default)]
    pub focused_window_frame: Option<Value>,
    #[serde(default)]
    pub focused_external_target: Option<Value>,
    #[serde(default)]
    pub desktop_attach_status: Option<Value>,
}
