pub mod apps;
pub mod audio_media;
pub mod clipboard;
pub mod dpi;
pub mod drives;
pub mod files;
pub mod guard;
pub mod icons;
pub mod indicator;
pub mod keys;
pub mod locks;
pub mod notify;
pub mod png;
pub mod quick_settings;
pub mod shell_context;
pub mod taskbar;
pub mod tray;
pub mod wins;
pub mod workerw;

pub use apps::{scan_applications, AppInfo};
pub use audio_media::{
    control_smtc, query_core_audio_state, query_smtc_state, set_app_volume,
    set_default_audio_device, set_master_mute, set_master_volume, AudioAppSessionInfo,
    AudioDeviceInfo, AudioMediaCallbacks, AudioMediaController, CoreAudioState, PrivacyOccupancy,
    SmtcState,
};
pub use clipboard::{
    dpapi_protect, dpapi_unprotect, ocr_image_bytes, ClipboardHistoryCallbacks,
    ClipboardHistoryController,
};
pub use dpi::enable_per_monitor_dpi_awareness;
pub use drives::{list_logical_drives, DriveInfo};
pub use files::{search_files, FileSearchItem, FileSearchResult, SearchBackend};
pub use guard::{run_cli_restore, run_guard_trampoline, run_watch_guardian, spawn_detached_guard};
pub use icons::IconExtractor;
pub use indicator::{restore_all_osd_indicators, should_suppress_osd, OsdIndicatorController};
pub use keys::{InputHookRuntime, WinEventCallbacks};
pub use locks::{
    acquire_instance_lock, try_acquire_shell_takeover_lock,
    try_acquire_shell_takeover_lock_with_retry, NamedMutexGuard,
};
pub use notify::{
    activate_windows_toast, dismiss_windows_toast, take_wpn_snapshot, SysNotifyCallbacks,
    SysNotifyController, SysNotifySnapshot,
};
pub use png::encode_rgba_to_png;
pub use quick_settings::{
    eject_removable_drive, query_quick_settings, set_airplane_mode, set_display_brightness,
    set_power_mode, BluetoothDeviceBattery, DisplayBrightnessInfo, NetworkQuickState,
    PowerQuickState, QuickSettingsCallbacks, QuickSettingsController, QuickSettingsSnapshot,
    RemovableDriveInfo,
};
pub use shell_context::run_shell_context_cli;
pub use taskbar::{ExplorerQueue, ExplorerQueueCallbacks, ShellTrayAtomics, TaskbarModeArg};
pub use tray::{restore_taskband_prop, TrayProxy, TrayProxyCallbacks, TrayRectReport};
pub use wins::{
    DisplayMetaInput, SimpleRectJson, Win32MonitorJson, WmConfigUpdate, WmMirrorSnapshot,
    WmPlacement, WmQueue, WmQueueCallbacks,
};
pub use workerw::DesktopAttachStatus;
