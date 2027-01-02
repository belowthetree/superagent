use sa_core::{KeyHookConfig, RectPx};
use sa_protocol::messages::{
    BinaryChunkMeta, EventEnvelope, RpcErrorPayload, RpcRequest, SessionSyncSnapshot,
};
use sa_protocol::{
    encode_binary_chunk_payload, BootstrapConfig, Frame, FramePriority, FrameType,
    MAX_BINARY_CHUNK_BYTES,
};
use sa_win32::{
    acquire_instance_lock, activate_windows_toast, control_smtc, dismiss_windows_toast,
    eject_removable_drive, list_logical_drives, ocr_image_bytes, query_core_audio_state,
    query_quick_settings, query_smtc_state, restore_all_osd_indicators, restore_taskband_prop,
    scan_applications, search_files, set_airplane_mode, set_app_volume, set_default_audio_device,
    set_display_brightness, set_master_mute, set_master_volume, set_power_mode,
    spawn_detached_guard, take_wpn_snapshot, try_acquire_shell_takeover_lock_with_retry,
    AudioMediaCallbacks, AudioMediaController, ClipboardHistoryCallbacks,
    ClipboardHistoryController, CoreAudioState, ExplorerQueue, ExplorerQueueCallbacks,
    IconExtractor, InputHookRuntime, NamedMutexGuard, OsdIndicatorController,
    QuickSettingsCallbacks, QuickSettingsController, QuickSettingsSnapshot, SearchBackend,
    ShellTrayAtomics, SimpleRectJson, SmtcState, SysNotifyCallbacks, SysNotifyController,
    SysNotifySnapshot, TaskbarModeArg, TrayProxy, TrayProxyCallbacks, TrayRectReport,
    WinEventCallbacks, WmConfigUpdate, WmMirrorSnapshot, WmPlacement, WmQueue, WmQueueCallbacks,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

#[derive(Clone)]
pub struct OutboundSender {
    queue: Arc<Mutex<sa_protocol::PriorityOutboundQueue>>,
    notify: Arc<Notify>,
}

impl OutboundSender {
    pub fn new(
        queue: Arc<Mutex<sa_protocol::PriorityOutboundQueue>>,
        notify: Arc<Notify>,
    ) -> Self {
        Self { queue, notify }
    }

    pub fn send(&self, frame: Frame) {
        if let Ok(mut q) = self.queue.lock() {
            q.push(frame);
        }
        self.notify.notify_one();
    }

    pub fn emit_event(&self, priority: FramePriority, event: &str, payload: Value) {
        let env = EventEnvelope {
            event: event.to_string(),
            payload,
        };
        if let Ok(frame) = Frame::json(FrameType::Event, priority, 0, &env) {
            self.send(frame);
        }
    }

    pub fn send_binary_blob(&self, req_id: u32, blob_id: &str, mime: &str, data: &[u8]) {
        let total_bytes = data.len() as u64;
        if data.is_empty() {
            let meta = BinaryChunkMeta {
                req_id,
                blob_id: blob_id.to_string(),
                seq: 0,
                is_final: true,
                total_bytes: 0,
                mime: mime.to_string(),
            };
            if let Ok(payload) = encode_binary_chunk_payload(&meta, &[]) {
                self.send(Frame {
                    frame_type: FrameType::BinaryChunk,
                    priority: FramePriority::Low,
                    req_id,
                    payload,
                });
            }
            return;
        }
        let chunks: Vec<&[u8]> = data.chunks(MAX_BINARY_CHUNK_BYTES).collect();
        let last_idx = chunks.len().saturating_sub(1);
        for (seq, slice) in chunks.into_iter().enumerate() {
            let meta = BinaryChunkMeta {
                req_id,
                blob_id: blob_id.to_string(),
                seq: seq as u32,
                is_final: seq == last_idx,
                total_bytes,
                mime: mime.to_string(),
            };
            if let Ok(payload) = encode_binary_chunk_payload(&meta, slice) {
                self.send(Frame {
                    frame_type: FrameType::BinaryChunk,
                    priority: FramePriority::Low,
                    req_id,
                    payload,
                });
            }
        }
    }
}

struct RuntimeCallbacks {
    outbound: OutboundSender,
    snapshot_epoch: Arc<AtomicU64>,
    blob_seq: Arc<AtomicU64>,
    foreground_hwnd: Arc<Mutex<Option<String>>>,
    wm_queue: Arc<Mutex<Option<WmQueue>>>,
}

impl WinEventCallbacks for RuntimeCallbacks {
    fn on_hook_event(&self, event: Value) {
        let ev_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let is_high = matches!(
            ev_type,
            "alt-tab"
                | "ctrl-alt-tab"
                | "alt-release"
                | "confirm"
                | "cancel"
                | "nav"
                | "win-tap"
                | "win-d"
                | "win-e"
                | "win-s"
                | "win-w"
                | "win-q"
                | "alt-space"
                | "outside-click"
                | "win-arrow"
                | "ctrl-win-arrow"
                | "shift-win-arrow"
                | "win-n"
                | "win-m"
                | "close-selected"
                | "start-menu-intercepted"
        );
        if matches!(
            ev_type,
            "win-show" | "win-hide" | "win-destroy" | "win-minimize" | "win-restore" | "win-drag-end"
        ) {
            if let Ok(g) = self.wm_queue.lock() {
                if let Some(ref q) = *g {
                    q.request_mirror_refresh();
                }
            }
        }
        let priority = if is_high {
            FramePriority::High
        } else {
            FramePriority::Normal
        };
        self.outbound.emit_event(priority, "hook.event", event);
    }

    fn on_foreground_changed(&self, hwnd: String) {
        if let Ok(mut fg) = self.foreground_hwnd.lock() {
            *fg = Some(hwnd.clone());
        }
        if let Ok(g) = self.wm_queue.lock() {
            if let Some(ref q) = *g {
                q.request_mirror_refresh();
            }
        }
        let epoch = self.snapshot_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.outbound.emit_event(
            FramePriority::Normal,
            "mirror.delta",
            json!({
                "snapshotEpoch": epoch,
                "foregroundHwnd": hwnd,
            }),
        );
    }
}

impl WmQueueCallbacks for RuntimeCallbacks {
    fn on_mirror_snapshot(&self, snap: WmMirrorSnapshot) {
        if let Ok(mut fg) = self.foreground_hwnd.lock() {
            *fg = snap.foreground_hwnd.clone();
        }
        let epoch = self.snapshot_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.outbound.emit_event(
            FramePriority::Normal,
            "mirror.delta",
            json!({
                "snapshotEpoch": epoch,
                "foregroundHwnd": snap.foreground_hwnd,
                "windowsSnapshot": snap.windows_snapshot,
                "topmostBandSnapshot": snap.topmost_band_snapshot,
                "monitors": snap.monitors,
                "virtualScreenBoundsPx": snap.virtual_screen_bounds_px,
                "systemWorkAreaPx": snap.system_work_area_px,
                "fullscreenByDisplay": snap.fullscreen_by_display,
                "focusedWindowFrame": snap.focused_window_frame,
                "focusedExternalTarget": snap.focused_external_target,
                "desktopAttachStatus": snap.desktop_attach_status,
            }),
        );
    }
}

impl ExplorerQueueCallbacks for RuntimeCallbacks {
    fn on_appbar_notify(&self, display_id: String, code: u32, lparam: i64) {
        self.outbound.emit_event(
            FramePriority::High,
            "appbar.notify",
            json!({
                "displayId": display_id,
                "code": code,
                "lParam": lparam,
            }),
        );
    }

    fn on_taskbar_status(&self, status: sa_protocol::messages::TaskbarMirrorState) {
        let epoch = self.snapshot_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.outbound.emit_event(
            FramePriority::Normal,
            "taskbar.status",
            json!({
                "snapshotEpoch": epoch,
                "taskbarState": status,
            }),
        );
    }

    fn on_tray_corner_hover(&self) {
        self.outbound.emit_event(
            FramePriority::Normal,
            "hook.event",
            json!({ "type": "tray-corner-hover" }),
        );
    }

    fn on_display_change(&self) {
        if let Ok(g) = self.wm_queue.lock() {
            if let Some(ref q) = *g {
                q.request_mirror_refresh();
            }
        }
    }
}

impl TrayProxyCallbacks for RuntimeCallbacks {
    fn on_tray_snapshot(&self, icons: Vec<Value>, badges: Vec<Value>, progress: Vec<Value>) {
        let epoch = self.snapshot_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.outbound.emit_event(
            FramePriority::Normal,
            "tray.snapshot",
            json!({
                "snapshotEpoch": epoch,
                "trayIcons": icons,
                "trayBadges": badges,
                "trayProgress": progress,
            }),
        );
    }
}

impl SysNotifyCallbacks for RuntimeCallbacks {
    fn on_sys_notify_snapshot(&self, snapshot: SysNotifySnapshot) {
        self.outbound.emit_event(
            FramePriority::Normal,
            "sysNotify.snapshot",
            serde_json::to_value(snapshot).unwrap_or_else(|_| json!({ "available": false, "items": [] })),
        );
    }
}

impl AudioMediaCallbacks for RuntimeCallbacks {
    fn on_media_state(&self, state: SmtcState, cover_bytes: Option<Vec<u8>>) {
        let mut payload = serde_json::to_value(&state).unwrap_or_else(|_| json!({ "available": false }));
        if let Some(bytes) = cover_bytes {
            let seq = self.blob_seq.fetch_add(1, Ordering::AcqRel);
            let blob_id = format!("cover-evt-{seq}");
            let mime = detect_image_mime(&bytes);
            self.outbound.send_binary_blob(0, &blob_id, mime, &bytes);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("coverBlobId".into(), json!(blob_id));
                obj.insert("coverMime".into(), json!(mime));
                obj.insert("coverTotalBytes".into(), json!(bytes.len()));
            }
        }
        self.outbound.emit_event(FramePriority::Normal, "media.state", payload);
    }

    fn on_audio_state(&self, state: CoreAudioState) {
        self.outbound.emit_event(
            FramePriority::Normal,
            "audio.state",
            serde_json::to_value(state).unwrap_or_else(|_| json!({ "available": false })),
        );
    }
}

impl QuickSettingsCallbacks for RuntimeCallbacks {
    fn on_quick_settings_state(&self, state: QuickSettingsSnapshot) {
        self.outbound.emit_event(
            FramePriority::Normal,
            "quickSettings.state",
            serde_json::to_value(state).unwrap_or_else(|_| json!({ "available": false })),
        );
    }
}

impl ClipboardHistoryCallbacks for RuntimeCallbacks {
    fn on_clipboard_entry(&self, item: sa_core::ClipboardHistoryItem) {
        self.outbound.emit_event(
            FramePriority::Normal,
            "clipboard.entry",
            serde_json::to_value(item).unwrap_or(Value::Null),
        );
    }
}

fn detect_image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF") {
        "image/gif"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else {
        "image/png"
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if !clean.len().is_multiple_of(4) {
        return Err("invalid base64 length".into());
    }
    let val = |b: u8| -> Result<u8, String> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("invalid base64 byte".into()),
        }
    };
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.as_chunks::<4>().0 {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

pub struct DaemonRuntime {
    _instance_lock: NamedMutexGuard,
    _shell_lock: Option<NamedMutexGuard>,
    pub has_shell_lock: bool,
    pub shutdown_flag: Arc<AtomicBool>,
    pub shutdown_notify: Arc<Notify>,
    shutdown_executed: AtomicBool,
    snapshot_epoch: Arc<AtomicU64>,
    foreground_hwnd: Arc<Mutex<Option<String>>>,
    held_overlay_arms: Mutex<Option<Value>>,
    explorer_queue: Mutex<Option<ExplorerQueue>>,
    wm_queue: Arc<Mutex<Option<WmQueue>>>,
    tray_proxy: Mutex<Option<TrayProxy>>,
    tray_atomics: Arc<ShellTrayAtomics>,
    callbacks: Arc<RuntimeCallbacks>,
    osd_controller: Arc<OsdIndicatorController>,
    sys_notify: Arc<SysNotifyController>,
    sys_notify_op_lock: Arc<tokio::sync::Mutex<()>>,
    audio_media: Arc<AudioMediaController>,
    audio_media_op_lock: Arc<tokio::sync::Mutex<()>>,
    quick_settings: Arc<QuickSettingsController>,
    quick_settings_op_lock: Arc<tokio::sync::Mutex<()>>,
    clipboard_history: Arc<ClipboardHistoryController>,
    clipboard_op_lock: Arc<tokio::sync::Mutex<()>>,
    input_hooks: Mutex<Option<InputHookRuntime>>,
    icon_extractor: Arc<IconExtractor>,
    shell_io_sem: Arc<tokio::sync::Semaphore>,
    outbound: OutboundSender,
    blob_seq: Arc<AtomicU64>,
    last_layout_epoch: Mutex<std::collections::HashMap<String, u64>>,
    userdata_dir: String,
    electron_pid: u32,
    shell_takeover_disabled: bool,
    hooks_disabled: bool,
}

impl DaemonRuntime {
    pub fn start(cfg: &BootstrapConfig, outbound: OutboundSender) -> Result<Self, String> {
        let instance_lock = acquire_instance_lock(&cfg.userdata_dir)?
            .ok_or_else(|| "another sa-native-core instance already owns this userdataDir".to_string())?;

        let (shell_lock, has_shell_lock) = if cfg.disable_shell_takeover {
            (None, false)
        } else {
            match try_acquire_shell_takeover_lock_with_retry(8, 100)? {
                Some(guard) => (Some(guard), true),
                None => (None, false),
            }
        };

        if has_shell_lock && !cfg.disable_shell_takeover {
            let daemon_pid = std::process::id();
            let _ = spawn_detached_guard(daemon_pid, cfg.electron_pid, &cfg.userdata_dir);
        }

        let snapshot_epoch = Arc::new(AtomicU64::new(1));
        let blob_seq = Arc::new(AtomicU64::new(1));
        let foreground_hwnd = Arc::new(Mutex::new(None));
        let wm_queue = Arc::new(Mutex::new(None));
        let callbacks = Arc::new(RuntimeCallbacks {
            outbound: outbound.clone(),
            snapshot_epoch: Arc::clone(&snapshot_epoch),
            blob_seq: Arc::clone(&blob_seq),
            foreground_hwnd: Arc::clone(&foreground_hwnd),
            wm_queue: Arc::clone(&wm_queue),
        });

        let tray_atomics = Arc::new(ShellTrayAtomics::default());
        let osd_controller = Arc::new(OsdIndicatorController::new(false));
        let sys_notify = Arc::new(SysNotifyController::new(
            Arc::clone(&callbacks) as Arc<dyn SysNotifyCallbacks>
        ));
        let audio_media = Arc::new(AudioMediaController::new(
            Arc::clone(&callbacks) as Arc<dyn AudioMediaCallbacks>
        ));
        let quick_settings = Arc::new(QuickSettingsController::new(
            Arc::clone(&callbacks) as Arc<dyn QuickSettingsCallbacks>
        ));
        let clipboard_history = Arc::new(ClipboardHistoryController::new(
            &cfg.userdata_dir,
            Arc::clone(&callbacks) as Arc<dyn ClipboardHistoryCallbacks>,
        ));
        let explorer_queue = ExplorerQueue::start(
            cfg.userdata_dir.clone(),
            has_shell_lock,
            Arc::clone(&tray_atomics),
            Arc::clone(&callbacks) as Arc<dyn ExplorerQueueCallbacks>,
        )?;

        let started_wm = WmQueue::start(
            cfg.electron_pid,
            Arc::clone(&callbacks) as Arc<dyn WmQueueCallbacks>,
        )?;
        if let Ok(mut g) = wm_queue.lock() {
            *g = Some(started_wm);
        }

        // Keep TrayProxy stopped on daemon start; host enables it explicitly via `tray.setEnabled`
        // so `trayBackend: 'uia-legacy'` never raises Shell_TrayWnd or hijacks TaskbandHWND.
        let tray_proxy = None;

        let input_hooks = if cfg.disable_hooks {
            None
        } else {
            let start_menu_takeover = has_shell_lock && !cfg.disable_shell_takeover;
            Some(InputHookRuntime::start(
                cfg.electron_pid,
                KeyHookConfig {
                    start_menu_takeover,
                    ..KeyHookConfig::default()
                },
                Arc::clone(&osd_controller),
                start_menu_takeover,
                Arc::clone(&callbacks) as Arc<dyn WinEventCallbacks>,
            )?)
        };

        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let shutdown_notify = Arc::new(Notify::new());

        Ok(Self {
            _instance_lock: instance_lock,
            _shell_lock: shell_lock,
            has_shell_lock,
            shutdown_flag,
            shutdown_notify,
            shutdown_executed: AtomicBool::new(false),
            snapshot_epoch,
            foreground_hwnd,
            held_overlay_arms: Mutex::new(None),
            explorer_queue: Mutex::new(Some(explorer_queue)),
            wm_queue,
            tray_proxy: Mutex::new(tray_proxy),
            tray_atomics,
            callbacks,
            osd_controller,
            sys_notify,
            sys_notify_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            audio_media,
            audio_media_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            quick_settings,
            quick_settings_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            clipboard_history,
            clipboard_op_lock: Arc::new(tokio::sync::Mutex::new(())),
            input_hooks: Mutex::new(input_hooks),
            icon_extractor: Arc::new(IconExtractor::default()),
            shell_io_sem: Arc::new(tokio::sync::Semaphore::new(6)),
            outbound,
            blob_seq,
            last_layout_epoch: Mutex::new(std::collections::HashMap::new()),
            userdata_dir: cfg.userdata_dir.clone(),
            electron_pid: cfg.electron_pid,
            shell_takeover_disabled: cfg.disable_shell_takeover,
            hooks_disabled: cfg.disable_hooks,
        })
    }

    pub async fn build_session_sync(&self) -> SessionSyncSnapshot {
        let taskbar_rx = self
            .explorer_queue
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|q| q.get_taskbar_status_async()));
        let appbars_rx = self
            .explorer_queue
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|q| q.get_appbars_async()));

        let taskbar_fallback = self
            .explorer_queue
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|q| q.snapshot()))
            .unwrap_or_else(|| sa_protocol::messages::TaskbarMirrorState {
                mode: "native".into(),
                taskbar_hidden: false,
                auto_hide_active: false,
                auto_hide_changed_by_us: false,
                prev_auto_hide_state: 0,
                visibility: sa_core::TaskbarVisibilityDetail::new(false, None, false),
                message: "unavailable".into(),
            });
        let taskbar_state = match taskbar_rx {
            Some(rx) => tokio::time::timeout(Duration::from_millis(1500), rx)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or(taskbar_fallback),
            None => taskbar_fallback,
        };
        let registered_app_bars = match appbars_rx {
            Some(rx) => tokio::time::timeout(Duration::from_millis(1500), rx)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default(),
            None => Vec::new(),
        };
        let hook_config = self
            .input_hooks
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|h| h.current_config()))
            .unwrap_or_default();
        let wm_snap = self
            .wm_queue
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|q| q.snapshot()))
            .unwrap_or_default();
        let fg = wm_snap
            .foreground_hwnd
            .clone()
            .or_else(|| self.foreground_hwnd.lock().ok().and_then(|g| g.clone()));
        let arms = self.held_overlay_arms.lock().ok().and_then(|g| g.clone());
        let monitors = wm_snap
            .monitors
            .into_iter()
            .filter_map(|m| serde_json::to_value(m).ok())
            .collect();
        let virtual_screen_bounds_px = wm_snap
            .virtual_screen_bounds_px
            .and_then(|r| serde_json::to_value(r).ok());
        let system_work_area_px = wm_snap
            .system_work_area_px
            .and_then(|r| serde_json::to_value(r).ok());

        let (tray_icons, tray_badges, tray_progress) = self
            .tray_proxy
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|p| p.snapshot()))
            .unwrap_or_default();

        SessionSyncSnapshot {
            snapshot_epoch: self.snapshot_epoch.load(Ordering::Acquire),
            has_shell_takeover_lock: self.has_shell_lock,
            taskbar_state,
            registered_app_bars,
            tray_icons,
            tray_badges,
            tray_progress,
            windows_snapshot: wm_snap.windows_snapshot,
            foreground_hwnd: fg,
            topmost_band_snapshot: wm_snap.topmost_band_snapshot,
            work_areas: Vec::new(),
            hook_config,
            held_overlay_arms: arms,
            monitors,
            virtual_screen_bounds_px,
            system_work_area_px,
            fullscreen_by_display: wm_snap.fullscreen_by_display,
            focused_window_frame: wm_snap.focused_window_frame,
            focused_external_target: wm_snap.focused_external_target,
            desktop_attach_status: wm_snap.desktop_attach_status,
        }
    }

    /// Synchronously filters stale layoutEpoch requests in arrival order before spawning tasks.
    pub fn prepare_layout_epoch(&self, req: &RpcRequest) -> bool {
        if let Some(epoch) = req.layout_epoch {
            if let Ok(mut map) = self.last_layout_epoch.lock() {
                let prev = map.get(&req.method).copied().unwrap_or(0);
                if epoch < prev {
                    return false;
                }
                map.insert(req.method.clone(), epoch);
            }
        }
        true
    }

    /// Executes strictly ordered, purely non-blocking RPCs (atomics / unbounded queue enqueues)
    /// inline on the pipe read loop without spawning a Tokio task, guaranteeing strict
    /// arrival-order FIFO enqueueing independent of Tokio's scheduler and ahead of any inline
    /// `lifecycle.shutdown`. Returns `Err(req)` for methods that require async execution or
    /// Win32 blocking work.
    pub fn try_handle_sync_rpc(
        &self,
        req: RpcRequest,
    ) -> Result<Result<Value, RpcErrorPayload>, RpcRequest> {
        if !is_ordered_sync_rpc(&req.method) {
            return Err(req);
        }
        let parse_hwnd = |v: Option<&Value>| -> Option<u64> {
            v.and_then(|x| x.as_str()).and_then(|s| s.parse::<u64>().ok())
        };
        let parse_rect = |v: Option<&Value>| -> Option<SimpleRectJson> {
            v.and_then(|x| serde_json::from_value::<SimpleRectJson>(x.clone()).ok())
        };

        let res = match req.method.as_str() {
            "hook.configure" => {
                match serde_json::from_value::<KeyHookConfig>(req.params) {
                    Ok(mut cfg) => {
                        let effective_start_menu = effective_start_menu_takeover(
                            cfg.start_menu_takeover,
                            self.has_shell_lock,
                            self.shell_takeover_disabled,
                        );
                        cfg.start_menu_takeover = effective_start_menu;
                        if let Ok(guard) = self.input_hooks.lock() {
                            if let Some(ref h) = *guard {
                                h.configure(cfg);
                                h.set_start_menu_takeover(effective_start_menu);
                            }
                        }
                        Ok(json!({ "ok": true, "hooksDisabled": self.hooks_disabled }))
                    }
                    Err(e) => Err(RpcErrorPayload {
                        code: "invalid_params".into(),
                        message: format!("hook.configure: {e}"),
                        retryable: false,
                    }),
                }
            }
            "hook.resetAltTab" => {
                if let Ok(guard) = self.input_hooks.lock() {
                    if let Some(ref h) = *guard {
                        h.reset_alt_tab();
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "hook.setOverlayCatcher" => {
                let overlay_hwnd = req
                    .params
                    .get("overlayHwnd")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<u64>().ok());
                let keep_hwnds: Vec<u64> = req
                    .params
                    .get("keepHwnds")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().and_then(|s| s.parse::<u64>().ok()))
                            .collect()
                    })
                    .unwrap_or_default();
                if let Ok(mut arms) = self.held_overlay_arms.lock() {
                    *arms = overlay_hwnd.map(|_| req.params.clone());
                }
                if let Ok(guard) = self.input_hooks.lock() {
                    if let Some(ref h) = *guard {
                        h.set_overlay_catcher(overlay_hwnd, &keep_hwnds);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "hook.toggleTrayOverflow" => {
                if let Ok(guard) = self.input_hooks.lock() {
                    if let Some(ref h) = *guard {
                        h.toggle_tray_overflow();
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "appbar.track" => {
                let display_id = req
                    .params
                    .get("displayId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("primary")
                    .to_string();
                if let Some(hwnd) = req
                    .params
                    .get("hwnd")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<u64>().ok())
                {
                    if let Ok(g) = self.explorer_queue.lock() {
                        if let Some(ref q) = *g {
                            q.track_external_appbar(display_id, hwnd);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "appbar.untrack" => {
                if let Some(hwnd) = req
                    .params
                    .get("hwnd")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<u64>().ok())
                {
                    if let Ok(g) = self.explorer_queue.lock() {
                        if let Some(ref q) = *g {
                            q.untrack_external_appbar(hwnd);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "appbar.clear" => {
                if let Ok(g) = self.explorer_queue.lock() {
                    if let Some(ref q) = *g {
                        q.clear_external_appbars();
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "tray.reportRects" => {
                let rects: Vec<TrayRectReport> = req
                    .params
                    .get("rects")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let fallback = parse_rect(req.params.get("fallbackRectPx")).map(|r| r.to_rect_px());
                if let Ok(g) = self.tray_proxy.lock() {
                    if let Some(ref p) = *g {
                        p.report_rects(rects, fallback);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "osd.notifyMediaChange" => {
                self.osd_controller.note_media_key_or_change();
                Ok(json!({ "ok": true }))
            }
            "wm.setConfig" => {
                let cfg: WmConfigUpdate = serde_json::from_value(req.params).unwrap_or(WmConfigUpdate {
                    floating_processes: None,
                    external_edge_drawer_hwnds: None,
                    displays: None,
                });
                if let Ok(g) = self.wm_queue.lock() {
                    if let Some(ref q) = *g {
                        q.set_config(cfg);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.applyRectsBatch" => {
                let list: Vec<WmPlacement> = req
                    .params
                    .get("placements")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                if let Ok(g) = self.wm_queue.lock() {
                    if let Some(ref q) = *g {
                        q.apply_rects(list);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.applyStackBatch" => {
                let list: Vec<WmPlacement> = req
                    .params
                    .get("placements")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                let after = parse_hwnd(req.params.get("insertAfterHwnd"));
                if let Ok(g) = self.wm_queue.lock() {
                    if let Some(ref q) = *g {
                        q.apply_stack(list, after);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.placeAfter" => {
                if let (Some(h), Some(a)) = (
                    parse_hwnd(req.params.get("hwnd")),
                    parse_hwnd(req.params.get("insertAfterHwnd")),
                ) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g {
                            q.place_after(h, a);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.nudgeBelow" => {
                let top_px = req.params.get("topPx").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                let did = req.params.get("displayId").and_then(|v| v.as_str()).map(|s| s.to_string());
                if let Ok(g) = self.wm_queue.lock() {
                    if let Some(ref q) = *g {
                        q.nudge_below(top_px, did);
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.setNoActivate" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    let no_act = req.params.get("noActivate").and_then(|v| v.as_bool()).unwrap_or(false);
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g {
                            q.set_no_activate(h, no_act);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.pinToBottom" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    let b = parse_rect(req.params.get("boundsPx"));
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g {
                            q.pin_to_bottom(h, b);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.raiseTopmost" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    let r = parse_rect(req.params.get("rectPx"));
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g {
                            q.raise_topmost(h, r);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.raiseNonTopmost" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    let r = parse_rect(req.params.get("rectPx"));
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g {
                            q.raise_non_topmost(h, r);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.enforceBoundsTopmost" => {
                if let (Some(h), Some(r)) = (
                    parse_hwnd(req.params.get("hwnd")),
                    parse_rect(req.params.get("rectPx")),
                ) {
                    let force = req.params.get("forceTopmost").and_then(|v| v.as_bool()).unwrap_or(false);
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g {
                            q.enforce_bounds_topmost(h, r, force);
                        }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.focus" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.focus(h); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.close" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.close(h); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.minimize" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.minimize(h); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.maximize" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.maximize(h); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.restore" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.restore(h); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.move" => {
                if let (Some(h), Some(r)) = (parse_hwnd(req.params.get("hwnd")), parse_rect(req.params.get("rect"))) {
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.move_window(h, r); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.parkOffscreen" => {
                if let Some(h) = parse_hwnd(req.params.get("hwnd")) {
                    let w = req.params.get("w").and_then(|v| v.as_i64()).unwrap_or(800) as i32;
                    let ht = req.params.get("h").and_then(|v| v.as_i64()).unwrap_or(600) as i32;
                    if let Ok(g) = self.wm_queue.lock() {
                        if let Some(ref q) = *g { q.park_offscreen(h, w, ht); }
                    }
                }
                Ok(json!({ "ok": true }))
            }
            "wm.showDesktopBatch" => {
                let parse_list = |k: &str| -> Vec<u64> {
                    req.params
                        .get(k)
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().and_then(|s| s.parse::<u64>().ok())).collect())
                        .unwrap_or_default()
                };
                let mins = parse_list("minimizeHwnds");
                let rests = parse_list("restoreHwnds");
                let foc = parse_hwnd(req.params.get("focusHwnd"));
                if let Ok(g) = self.wm_queue.lock() {
                    if let Some(ref q) = *g { q.show_desktop_batch(mins, rests, foc); }
                }
                Ok(json!({ "ok": true }))
            }
            _ => unreachable!("is_ordered_sync_rpc matched an unhandled method"),
        };
        Ok(res)
    }

    pub async fn handle_rpc(
        self: Arc<Self>,
        req: RpcRequest,
        req_id: u32,
    ) -> Result<Value, RpcErrorPayload> {
        let req = match self.try_handle_sync_rpc(req) {
            Ok(res) => return res,
            Err(req) => req,
        };
        let parse_hwnd = |v: Option<&Value>| -> Option<u64> {
            v.and_then(|x| x.as_str()).and_then(|s| s.parse::<u64>().ok())
        };
        let parse_rect = |v: Option<&Value>| -> Option<SimpleRectJson> {
            v.and_then(|x| serde_json::from_value::<SimpleRectJson>(x.clone()).ok())
        };

        match req.method.as_str() {
            "session.sync" => serde_json::to_value(self.build_session_sync().await).map_err(|e| {
                RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                }
            }),
            "taskbar.applyMode" => {
                let mode_str = req
                    .params
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("native");
                let mode = match mode_str {
                    "immersive" => TaskbarModeArg::Immersive,
                    "autohide" => TaskbarModeArg::Autohide,
                    _ => TaskbarModeArg::Native,
                };
                let (rx, fallback) = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| (q.apply_taskbar_mode_async(mode), q.snapshot())))
                    .ok_or_else(|| RpcErrorPayload {
                        code: "queue_unavailable".into(),
                        message: "explorer queue stopped".into(),
                        retryable: false,
                    })?;
                let state = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(fallback);
                serde_json::to_value(state).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "taskbar.rehideIfImmersive" => {
                let rx = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| q.rehide_if_immersive_async()));
                let ok = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(2000), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or(false),
                    None => false,
                };
                Ok(json!({ "ok": ok }))
            }
            "taskbar.restore" => {
                let (rx, fallback) = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| (q.restore_taskbar_async(false), q.snapshot())))
                    .ok_or_else(|| RpcErrorPayload {
                        code: "queue_unavailable".into(),
                        message: "explorer queue stopped".into(),
                        retryable: false,
                    })?;
                let state = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(fallback);
                serde_json::to_value(state).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "taskbar.getStatus" => {
                let (rx, fallback) = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| (q.get_taskbar_status_async(), q.snapshot())))
                    .ok_or_else(|| RpcErrorPayload {
                        code: "queue_unavailable".into(),
                        message: "explorer queue stopped".into(),
                        retryable: false,
                    })?;
                let state = tokio::time::timeout(Duration::from_millis(1500), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(fallback);
                serde_json::to_value(state).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "appbar.register" => {
                let display_id = req
                    .params
                    .get("displayId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("primary")
                    .to_string();
                let rect = RectPx {
                    left: req.params.get("left").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                    top: req.params.get("top").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                    right: req.params.get("right").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                    bottom: req.params.get("bottom").and_then(|v| v.as_i64()).unwrap_or(40) as i32,
                };
                let edge = sa_win32::taskbar::AppBarEdge::from_str_lossy(
                    req.params.get("edge").and_then(|v| v.as_str()),
                );
                let rx = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| q.register_appbar_async(display_id, rect, edge)));
                let res = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(2000), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or_else(|| Err("appbar register timeout".into())),
                    None => Err("explorer queue unavailable".into()),
                };
                match res {
                    Ok(final_rect) => Ok(json!({ "ok": true, "rectPx": final_rect })),
                    Err(message) => Err(RpcErrorPayload {
                        code: "appbar_error".into(),
                        message,
                        retryable: false,
                    }),
                }
            }
            "appbar.unregister" => {
                let display_id = req
                    .params
                    .get("displayId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("primary")
                    .to_string();
                let rx = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| q.unregister_appbar_async(display_id)));
                let ok = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(2000), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or(false),
                    None => false,
                };
                Ok(json!({ "ok": ok }))
            }
            "appbar.unregisterAll" => {
                let rx = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| q.unregister_all_appbars_async()));
                let ok = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(2000), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or(false),
                    None => false,
                };
                Ok(json!({ "ok": ok }))
            }
            "panic.restore" => {
                self.osd_controller.set_enabled(false);
                self.sys_notify.stop();
                self.audio_media.stop();
                self.quick_settings.stop();
                self.clipboard_history.stop();
                restore_all_osd_indicators();
                if let Ok(mut g) = self.tray_proxy.lock() {
                    if let Some(mut p) = g.take() {
                        p.stop();
                    }
                }
                restore_taskband_prop();
                if let Ok(guard) = self.input_hooks.lock() {
                    if let Some(ref h) = *guard {
                        h.configure(KeyHookConfig::default());
                        h.set_start_menu_takeover(false);
                        h.set_overlay_catcher(None, &[]);
                    }
                }
                let rx = self
                    .explorer_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| q.restore_taskbar_async(true)));
                if let Some(rx) = rx {
                    let _ = tokio::time::timeout(Duration::from_millis(2000), rx).await;
                }
                Ok(json!({ "ok": true }))
            }
            "tray.list" => {
                let (rx, active) = self
                    .tray_proxy
                    .lock()
                    .ok()
                    .map(|g| match g.as_ref() {
                        Some(p) => (Some(p.get_snapshot_async()), true),
                        None => (None, false),
                    })
                    .unwrap_or((None, false));
                let (items, badges, progress) = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(1200), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or_default(),
                    None => (Vec::new(), Vec::new(), Vec::new()),
                };
                Ok(json!({
                    "ok": true,
                    "proxyActive": active,
                    "items": items,
                    "badges": badges,
                    "progress": progress,
                }))
            }
            "tray.invoke" => {
                let id = req.params.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let sx = req.params.get("screenX").and_then(|v| v.as_i64()).map(|v| v as i32);
                let sy = req.params.get("screenY").and_then(|v| v.as_i64()).map(|v| v as i32);
                let rx = self.tray_proxy.lock().ok().and_then(|g| g.as_ref().map(|p| p.invoke_async(id, sx, sy)));
                let ok = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(1500), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or(false),
                    None => false,
                };
                Ok(json!({ "ok": ok }))
            }
            "tray.contextMenu" => {
                let id = req.params.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let sx = req.params.get("screenX").and_then(|v| v.as_i64()).map(|v| v as i32);
                let sy = req.params.get("screenY").and_then(|v| v.as_i64()).map(|v| v as i32);
                let rx = self.tray_proxy.lock().ok().and_then(|g| g.as_ref().map(|p| p.context_menu_async(id, sx, sy)));
                let ok = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(1500), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or(false),
                    None => false,
                };
                Ok(json!({ "ok": ok }))
            }
            "tray.setEnabled" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                if !self.has_shell_lock || self.shell_takeover_disabled {
                    return Ok(json!({ "ok": true, "proxyActive": false }));
                }
                let mut active = false;
                if let Ok(mut g) = self.tray_proxy.lock() {
                    if enabled {
                        if g.is_none() {
                            match TrayProxy::start(
                                self.electron_pid,
                                Arc::clone(&self.tray_atomics),
                                Arc::clone(&self.callbacks) as Arc<dyn TrayProxyCallbacks>,
                            ) {
                                Ok(p) => *g = Some(p),
                                Err(e) => eprintln!("[sa-native-core] tray-proxy start failed: {e}"),
                            }
                        }
                        active = g.is_some();
                    } else if let Some(mut p) = g.take() {
                        p.stop();
                        restore_taskband_prop();
                    }
                }
                Ok(json!({ "ok": true, "proxyActive": active }))
            }
            "osd.configure" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                self.osd_controller.set_enabled(enabled && self.has_shell_lock && !self.shell_takeover_disabled);
                Ok(json!({ "ok": true, "enabled": self.osd_controller.is_enabled() }))
            }
            "lifecycle.shutdown" => {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let rt_clone = Arc::clone(&self);
                let _ = std::thread::Builder::new()
                    .name("daemon-shutdown".into())
                    .spawn(move || {
                        rt_clone.graceful_shutdown();
                        let _ = tx.send(());
                    });
                let _ = tokio::time::timeout(Duration::from_millis(1200), rx).await;
                Ok(json!({ "ok": true }))
            }
            "wm.refreshMirror" => {
                let rx = self
                    .wm_queue
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|q| q.refresh_mirror_async()));
                let snap = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(1500), rx)
                        .await
                        .ok()
                        .and_then(|r| r.ok()),
                    None => None,
                };
                if let Some(snap) = snap {
                    let epoch = self.snapshot_epoch.load(Ordering::Acquire);
                    let mut val = serde_json::to_value(snap).unwrap_or_else(|_| json!({}));
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("snapshotEpoch".into(), json!(epoch));
                    }
                    Ok(json!({ "ok": true, "snapshot": val }))
                } else {
                    Ok(json!({ "ok": false }))
                }
            }
            "wm.resolveRuleTarget" => {
                let Some(h) = parse_hwnd(req.params.get("hwnd")) else { return Ok(Value::Null) };
                let rx = self.wm_queue.lock().ok().and_then(|g| g.as_ref().map(|q| q.resolve_rule_target_async(h)));
                let res = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(1000), rx).await.ok().and_then(|r| r.ok()).flatten(),
                    None => None,
                };
                Ok(res.unwrap_or(Value::Null))
            }
            "workerw.attach" => {
                let Some(h) = parse_hwnd(req.params.get("hwnd")) else {
                    return Ok(json!({ "supported": true, "attached": false, "mode": "fallback", "message": "invalid hwnd" }));
                };
                let b = parse_rect(req.params.get("boundsPx"));
                let rx = self.wm_queue.lock().ok().and_then(|g| g.as_ref().map(|q| q.attach_desktop_async(h, b)));
                let val = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(2500), rx).await.ok().and_then(|r| r.ok()).unwrap_or(Value::Null),
                    None => Value::Null,
                };
                Ok(val)
            }
            "workerw.detach" => {
                let Some(h) = parse_hwnd(req.params.get("hwnd")) else {
                    return Ok(json!({ "supported": true, "attached": false, "mode": "detached", "message": "invalid hwnd" }));
                };
                let rx = self.wm_queue.lock().ok().and_then(|g| g.as_ref().map(|q| q.detach_desktop_async(h)));
                let val = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(2000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(Value::Null),
                    None => Value::Null,
                };
                Ok(val)
            }
            "workerw.status" => {
                let rx = self.wm_queue.lock().ok().and_then(|g| g.as_ref().map(|q| q.desktop_status_async()));
                let val = match rx {
                    Some(rx) => tokio::time::timeout(Duration::from_millis(1000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(Value::Null),
                    None => Value::Null,
                };
                Ok(val)
            }
            "drives.list" => {
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "drives": [] }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("shell-io-drives".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(list_logical_drives());
                });
                let drives = tokio::time::timeout(Duration::from_millis(5000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                Ok(json!({ "drives": drives }))
            }
            "apps.scan" => {
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "apps": [] }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("shell-io-apps".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(scan_applications());
                });
                let apps = tokio::time::timeout(Duration::from_millis(8000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                Ok(json!({ "apps": apps }))
            }
            "icons.extractBatch" => {
                let targets: Vec<String> = req
                    .params
                    .get("targets")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).take(32).collect())
                    .unwrap_or_default();
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "blobs": [] }));
                };
                let extractor = Arc::clone(&self.icon_extractor);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("shell-io-icons".into()).spawn(move || {
                    let _permit = permit;
                    let out: Vec<(String, Option<Vec<u8>>)> = targets
                        .into_iter()
                        .map(|t| {
                            let png = extractor.extract_target_png(&t);
                            (t, png)
                        })
                        .collect();
                    let _ = tx.send(out);
                });
                let results = tokio::time::timeout(Duration::from_millis(6000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                let mut blobs = Vec::new();
                for (target, png_opt) in results {
                    if let Some(png) = png_opt {
                        let seq = self.blob_seq.fetch_add(1, Ordering::AcqRel);
                        let blob_id = format!("icon-{req_id}-{seq}");
                        self.outbound.send_binary_blob(req_id, &blob_id, "image/png", &png);
                        blobs.push(json!({
                            "target": target,
                            "blobId": blob_id,
                            "mime": "image/png",
                            "totalBytes": png.len(),
                        }));
                    }
                }
                Ok(json!({ "blobs": blobs }))
            }
            "icons.forWindow" => {
                let Some(h) = parse_hwnd(req.params.get("hwnd")) else {
                    return Ok(json!({ "blob": Value::Null }));
                };
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "blob": Value::Null }));
                };
                let extractor = Arc::clone(&self.icon_extractor);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("shell-io-wicon".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(extractor.extract_window_icon_png(h));
                });
                let png_opt = tokio::time::timeout(Duration::from_millis(2000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .flatten();
                if let Some(png) = png_opt {
                    let seq = self.blob_seq.fetch_add(1, Ordering::AcqRel);
                    let blob_id = format!("wicon-{req_id}-{seq}");
                    self.outbound.send_binary_blob(req_id, &blob_id, "image/png", &png);
                    Ok(json!({ "blob": { "blobId": blob_id, "mime": "image/png", "totalBytes": png.len() } }))
                } else {
                    Ok(json!({ "blob": Value::Null }))
                }
            }
            "files.search" => {
                let query = req.params.get("query").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let limit = req.params.get("limit").and_then(|v| v.as_u64()).unwrap_or(10) as usize;
                let backend = SearchBackend::from_str_opt(req.params.get("searchBackend").and_then(|v| v.as_str()));
                let repo_root = req.params.get("repoRoot").and_then(|v| v.as_str()).map(|s| s.to_string());
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return serde_json::to_value(sa_win32::FileSearchResult {
                        backend_used: "busy".into(),
                        items: Vec::new(),
                    })
                    .map_err(|e| RpcErrorPayload {
                        code: "serialize_error".into(),
                        message: e.to_string(),
                        retryable: true,
                    });
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("shell-io-search".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(search_files(&query, limit, backend, repo_root.as_deref()));
                });
                let res = tokio::time::timeout(Duration::from_millis(4000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(sa_win32::FileSearchResult {
                        backend_used: "timeout".into(),
                        items: Vec::new(),
                    });
                serde_json::to_value(res).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "sysNotify.configure" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let op_guard = Arc::clone(&self.sys_notify_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.sys_notify);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-sysnotify-cfg".into()).spawn(move || {
                    let _op = op_guard;
                    ctrl.set_enabled(enabled);
                    let _ = tx.send(ctrl.is_enabled());
                });
                let cur = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_else(|| self.sys_notify.is_enabled());
                Ok(json!({ "ok": true, "enabled": cur }))
            }
            "sysNotify.list" => {
                if !self.sys_notify.is_enabled() {
                    return Ok(json!({ "available": false, "degradedReason": "subsystem_disabled", "items": [] }));
                }
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "available": false, "degradedReason": "busy", "items": [] }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-sysnotify-list".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(take_wpn_snapshot());
                });
                let snap = tokio::time::timeout(Duration::from_millis(5000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(SysNotifySnapshot {
                        available: false,
                        degraded_reason: Some("timeout".into()),
                        items: Vec::new(),
                    });
                serde_json::to_value(snap).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "sysNotify.activate" => {
                if !self.sys_notify.is_enabled() {
                    return Ok(json!({ "ok": false, "error": "subsystem_disabled" }));
                }
                let app_id = req.params.get("externalAppId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let launch = req.params.get("launchArgs").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-sysnotify-act".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(activate_windows_toast(&app_id, &launch));
                });
                let ok = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "sysNotify.dismiss" => {
                let toast_id = req.params.get("toastId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-sysnotify-dis".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(dismiss_windows_toast(&toast_id));
                });
                let ok = tokio::time::timeout(Duration::from_millis(2000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "media.configure" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let op_guard = Arc::clone(&self.audio_media_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-media-cfg".into()).spawn(move || {
                    let _op = op_guard;
                    ctrl.set_media_enabled(enabled);
                    let _ = tx.send(true);
                });
                let ok = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok, "enabled": enabled }))
            }
            "media.getState" => {
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "available": false, "hasSession": false }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-media-get".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(query_smtc_state());
                });
                let (state, cover_opt) = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                let mut payload = serde_json::to_value(&state).unwrap_or_else(|_| json!({ "available": false }));
                if let Some(bytes) = cover_opt {
                    let seq = self.blob_seq.fetch_add(1, Ordering::AcqRel);
                    let blob_id = format!("cover-{req_id}-{seq}");
                    let mime = detect_image_mime(&bytes);
                    self.outbound.send_binary_blob(req_id, &blob_id, mime, &bytes);
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("coverBlobId".into(), json!(blob_id));
                        obj.insert("coverMime".into(), json!(mime));
                        obj.insert("coverTotalBytes".into(), json!(bytes.len()));
                    }
                }
                Ok(payload)
            }
            "media.control" => {
                let action = req.params.get("action").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let position_ms = req.params.get("positionMs").and_then(|v| v.as_i64());
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false }));
                };
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-media-ctl".into()).spawn(move || {
                    let _permit = permit;
                    let ok = control_smtc(&action, position_ms);
                    if ok {
                        ctrl.wake();
                    }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2500), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "audio.configure" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let op_guard = Arc::clone(&self.audio_media_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-audio-cfg".into()).spawn(move || {
                    let _op = op_guard;
                    ctrl.set_audio_enabled(enabled);
                    let _ = tx.send(true);
                });
                let ok = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok, "enabled": enabled }))
            }
            "audio.getState" => {
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "available": false }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-audio-get".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(query_core_audio_state());
                });
                let state = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                serde_json::to_value(state).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "audio.setMasterVolume" => {
                let vol = req.params.get("volume").and_then(|v| v.as_u64()).unwrap_or(0).min(100) as u32;
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-audio-vol".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_master_volume(vol);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "audio.setMasterMute" => {
                let muted = req.params.get("muted").and_then(|v| v.as_bool()).unwrap_or(false);
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-audio-mute".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_master_mute(muted);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "audio.setDefaultDevice" => {
                let dev_id = req.params.get("deviceId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-audio-dev".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_default_audio_device(&dev_id);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2500), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "audio.setAppVolume" => {
                let pid = req.params.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let vol = req.params.get("volume").and_then(|v| v.as_u64()).map(|v| v.min(100) as u32);
                let muted = req.params.get("muted").and_then(|v| v.as_bool());
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.audio_media);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-audio-app".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_app_volume(pid, vol, muted);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "quickSettings.configure" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let op_guard = Arc::clone(&self.quick_settings_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.quick_settings);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-qs-cfg".into()).spawn(move || {
                    let _op = op_guard;
                    ctrl.set_enabled(enabled);
                    let _ = tx.send(ctrl.is_enabled());
                });
                let cur = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_else(|| self.quick_settings.is_enabled());
                Ok(json!({ "ok": true, "enabled": cur }))
            }
            "quickSettings.getState" => {
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "available": false }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-qs-get".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(query_quick_settings());
                });
                let snap = tokio::time::timeout(Duration::from_millis(4000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                serde_json::to_value(snap).map_err(|e| RpcErrorPayload {
                    code: "serialize_error".into(),
                    message: e.to_string(),
                    retryable: false,
                })
            }
            "quickSettings.setBrightness" => {
                let monitor_id = req.params.get("monitorId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let level = req.params.get("level").and_then(|v| v.as_u64()).unwrap_or(0).min(100) as u32;
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.quick_settings);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-qs-bright".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_display_brightness(&monitor_id, level);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(3000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "quickSettings.setPowerMode" => {
                let mode = req.params.get("mode").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.quick_settings);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-qs-power".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_power_mode(&mode);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "quickSettings.setAirplaneMode" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.quick_settings);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-qs-air".into()).spawn(move || {
                    let _permit = permit;
                    let ok = set_airplane_mode(enabled);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(4000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "quickSettings.ejectDrive" => {
                let letter = req.params.get("driveLetter").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let permit = tokio::time::timeout(
                    Duration::from_millis(1000),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "error": "busy" }));
                };
                let ctrl = Arc::clone(&self.quick_settings);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-qs-eject".into()).spawn(move || {
                    let _permit = permit;
                    let ok = eject_removable_drive(&letter);
                    if ok { ctrl.wake(); }
                    let _ = tx.send(ok);
                });
                let ok = tokio::time::timeout(Duration::from_millis(4000), rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "clipboardHistory.configure" => {
                let enabled = req.params.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                let op_guard = Arc::clone(&self.clipboard_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.clipboard_history);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-clip-cfg".into()).spawn(move || {
                    let _op = op_guard;
                    ctrl.set_enabled(enabled);
                    let _ = tx.send(ctrl.is_enabled());
                });
                let cur = tokio::time::timeout(Duration::from_millis(3000), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_else(|| self.clipboard_history.is_enabled());
                Ok(json!({ "ok": true, "enabled": cur }))
            }
            "clipboardHistory.list" => {
                let limit = req.params.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
                let items = self.clipboard_history.list(limit);
                Ok(json!({ "ok": true, "enabled": self.clipboard_history.is_enabled(), "items": items }))
            }
            "clipboardHistory.delete" => {
                let id = req.params.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let op_guard = Arc::clone(&self.clipboard_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.clipboard_history);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-clip-del".into()).spawn(move || {
                    let _op = op_guard;
                    let _ = tx.send(ctrl.delete(&id));
                });
                let ok = tokio::time::timeout(Duration::from_millis(2500), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "clipboardHistory.clear" => {
                let op_guard = Arc::clone(&self.clipboard_op_lock).lock_owned().await;
                let ctrl = Arc::clone(&self.clipboard_history);
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-clip-clr".into()).spawn(move || {
                    let _op = op_guard;
                    ctrl.clear();
                    let _ = tx.send(true);
                });
                let ok = tokio::time::timeout(Duration::from_millis(2500), rx)
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or(false);
                Ok(json!({ "ok": ok }))
            }
            "clipboardHistory.ocr" => {
                let b64 = req.params.get("imageBase64").and_then(|v| v.as_str()).unwrap_or("");
                let stripped = b64.split_once(',').map(|(_, r)| r).unwrap_or(b64);
                let Ok(bytes) = decode_base64(stripped) else {
                    return Ok(json!({ "ok": false, "text": "", "error": "invalid_base64" }));
                };
                if bytes.len() > 16 * 1024 * 1024 {
                    return Ok(json!({ "ok": false, "text": "", "error": "image_too_large" }));
                }
                let permit = tokio::time::timeout(
                    Duration::from_millis(1500),
                    Arc::clone(&self.shell_io_sem).acquire_owned(),
                )
                .await
                .ok()
                .and_then(|r| r.ok());
                let Some(permit) = permit else {
                    return Ok(json!({ "ok": false, "text": "", "error": "busy" }));
                };
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = std::thread::Builder::new().name("winrt-ocr".into()).spawn(move || {
                    let _permit = permit;
                    let _ = tx.send(ocr_image_bytes(&bytes));
                });
                match tokio::time::timeout(Duration::from_millis(8000), rx).await.ok().and_then(|r| r.ok()) {
                    Some(Ok(text)) => Ok(json!({ "ok": true, "text": text })),
                    Some(Err(e)) => Ok(json!({ "ok": false, "text": "", "error": e })),
                    None => Ok(json!({ "ok": false, "text": "", "error": "timeout" })),
                }
            }
            other => Err(RpcErrorPayload {
                code: "method_not_found".into(),
                message: format!("unknown method: {other}"),
                retryable: false,
            }),
        }
    }

    /// Idempotent shutdown: unhooks low-level keyboard/mouse hooks FIRST so synchronous
    /// SHAppBarMessage calls during restore cannot stall global user input.
    pub fn graceful_shutdown(&self) {
        if self.shutdown_executed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.osd_controller.set_enabled(false);
        self.sys_notify.stop();
        self.audio_media.stop();
        self.quick_settings.stop();
        self.clipboard_history.stop();
        restore_all_osd_indicators();
        if let Ok(mut guard) = self.input_hooks.lock() {
            if let Some(mut hooks) = guard.take() {
                hooks.stop();
            }
        }
        if let Ok(mut guard) = self.tray_proxy.lock() {
            if let Some(mut proxy) = guard.take() {
                proxy.stop();
            }
        }
        restore_taskband_prop();
        if let Ok(mut guard) = self.wm_queue.lock() {
            if let Some(mut wmq) = guard.take() {
                wmq.stop();
            }
        }
        let had_queue = if let Ok(mut guard) = self.explorer_queue.lock() {
            if let Some(mut eq) = guard.take() {
                eq.stop();
                true
            } else {
                false
            }
        } else {
            false
        };
        if !had_queue && self.has_shell_lock {
            let _ = sa_win32::taskbar::restore_from_ledger_or_props(&self.userdata_dir);
        }
    }
}

impl Drop for DaemonRuntime {
    fn drop(&mut self) {
        self.graceful_shutdown();
    }
}

pub fn effective_start_menu_takeover(
    requested: bool,
    has_shell_lock: bool,
    shell_takeover_disabled: bool,
) -> bool {
    requested && has_shell_lock && !shell_takeover_disabled
}

pub fn is_ordered_sync_rpc(method: &str) -> bool {
    matches!(
        method,
        "hook.configure"
            | "hook.resetAltTab"
            | "hook.setOverlayCatcher"
            | "hook.toggleTrayOverflow"
            | "appbar.track"
            | "appbar.untrack"
            | "appbar.clear"
            | "tray.reportRects"
            | "osd.notifyMediaChange"
            | "wm.setConfig"
            | "wm.applyRectsBatch"
            | "wm.applyStackBatch"
            | "wm.placeAfter"
            | "wm.nudgeBelow"
            | "wm.setNoActivate"
            | "wm.pinToBottom"
            | "wm.raiseTopmost"
            | "wm.raiseNonTopmost"
            | "wm.enforceBoundsTopmost"
            | "wm.focus"
            | "wm.close"
            | "wm.minimize"
            | "wm.maximize"
            | "wm.restore"
            | "wm.move"
            | "wm.parkOffscreen"
            | "wm.showDesktopBatch"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_ordered_sync_rpcs_and_keeps_blocking_rpcs_async() {
        for m in [
            "hook.configure",
            "hook.resetAltTab",
            "hook.setOverlayCatcher",
            "hook.toggleTrayOverflow",
            "appbar.track",
            "appbar.untrack",
            "appbar.clear",
            "tray.reportRects",
            "osd.notifyMediaChange",
            "wm.setConfig",
            "wm.applyRectsBatch",
            "wm.applyStackBatch",
            "wm.placeAfter",
            "wm.nudgeBelow",
            "wm.setNoActivate",
            "wm.pinToBottom",
            "wm.raiseTopmost",
            "wm.raiseNonTopmost",
            "wm.enforceBoundsTopmost",
            "wm.focus",
            "wm.close",
            "wm.minimize",
            "wm.maximize",
            "wm.restore",
            "wm.move",
            "wm.parkOffscreen",
            "wm.showDesktopBatch",
        ] {
            assert!(is_ordered_sync_rpc(m), "expected sync: {m}");
        }

        for m in [
            "session.sync",
            "taskbar.applyMode",
            "taskbar.restore",
            "appbar.register",
            "appbar.unregister",
            "panic.restore",
            "tray.list",
            "tray.setEnabled",
            "osd.configure",
            "lifecycle.shutdown",
            "wm.refreshMirror",
            "wm.resolveRuleTarget",
            "workerw.attach",
            "workerw.detach",
            "drives.list",
            "files.search",
        ] {
            assert!(!is_ordered_sync_rpc(m), "expected async: {m}");
        }
    }

    #[test]
    fn inline_sync_dispatch_preserves_fifo_order_on_current_thread_runtime() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("build current_thread runtime");

        let burst = vec![
            "wm.applyStackBatch(null)",
            "wm.raiseNonTopmost(home)",
            "wm.focus(home)",
            "wm.applyStackBatch(home)",
        ];

        let (inline_before_shutdown, spawned_before_shutdown) = rt.block_on(async {
            let inline_log = Arc::new(Mutex::new(Vec::new()));
            for item in &burst {
                if is_ordered_sync_rpc(item.split('(').next().unwrap()) {
                    inline_log.lock().unwrap().push(*item);
                }
            }
            // Observe state immediately before yielding (e.g. inline lifecycle.shutdown).
            let inline_res = inline_log.lock().unwrap().clone();

            let spawned_log = Arc::new(Mutex::new(Vec::new()));
            let mut handles = Vec::new();
            for item in &burst {
                let log = Arc::clone(&spawned_log);
                let val = *item;
                handles.push(tokio::spawn(async move {
                    log.lock().unwrap().push(val);
                }));
            }
            let spawned_res = spawned_log.lock().unwrap().clone();
            for h in handles {
                let _ = h.await;
            }
            (inline_res, spawned_res)
        });

        assert_eq!(inline_before_shutdown, burst);
        // Spawned tasks have not executed yet before yielding to the runtime / inline shutdown.
        assert!(spawned_before_shutdown.is_empty());

        let hook_burst = vec![
            "hook.configure(step=1,winW=false)",
            "hook.configure(step=2,winW=false)",
            "hook.configure(step=3,winW=true)",
        ];
        let hook_inline = rt.block_on(async {
            let log = Arc::new(Mutex::new(Vec::new()));
            for item in &hook_burst {
                if is_ordered_sync_rpc(item.split('(').next().unwrap()) {
                    log.lock().unwrap().push(*item);
                }
            }
            let res = log.lock().unwrap().clone();
            res
        });
        assert_eq!(hook_inline, hook_burst);
    }

    #[test]
    fn effective_start_menu_takeover_respects_lock_and_disable_flags() {
        assert!(effective_start_menu_takeover(true, true, false));
        assert!(!effective_start_menu_takeover(false, true, false));
        assert!(!effective_start_menu_takeover(true, false, false));
        assert!(!effective_start_menu_takeover(true, true, true));
    }
}
