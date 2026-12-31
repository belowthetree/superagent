pub mod clipboard_filter;
pub mod key_machine;
pub mod layout_room;
pub mod notify_xml;
pub mod search_score;
pub mod taskbar_ledger;
pub mod tray_state;
pub mod window_classify;

pub use clipboard_filter::{
    detect_sensitive_secret, evaluate_clipboard_exclusion, ClipboardBlockReason,
    ClipboardFilterDecision, ClipboardFormatSnapshot, ClipboardHistoryItem, ClipboardHistoryRing,
    CF_CAN_INCLUDE_IN_HISTORY, CF_CLIPBOARD_VIEWER_IGNORE, CF_EXCLUDE_CLIPBOARD_MONITOR,
};
pub use notify_xml::{
    decode_toast_payload_bytes, decode_xml_entities, filetime_100ns_to_unix_ms,
    filter_active_toasts, parse_toast_xml, substitute_template_vars, ParsedToastContent,
    ToastActionItem, WindowsToastRecord, WINDOWS_EPOCH_DIFF_100NS,
};

pub use key_machine::{
    modifier_bit_for_vk, KeyDecision, KeyHookConfig, KeyHookEvent, KeyInput, KeyMachine,
    OsModSnapshot, MOD_BIT_LALT, MOD_BIT_LCTRL, MOD_BIT_LSHIFT, MOD_BIT_LWIN, MOD_BIT_RALT,
    MOD_BIT_RCTRL, MOD_BIT_RSHIFT, MOD_BIT_RWIN,
};
pub use layout_room::{compute_follow_room_moves, RectPx, WindowRoomCandidate};
pub use search_score::{
    decode_utf16_strict, is_blacklisted_search_path, prepare_everything_query,
    sanitize_aqs_filename_term, score_search_candidate, SearchQueryError,
};
pub use taskbar_ledger::{
    compute_effectively_visible, ModifiedTaskbarWindow, TaskbarTakeoverLedger,
    TaskbarVisibilityDetail, TASKBAR_LEDGER_SCHEMA_VERSION,
};
pub use tray_state::{
    pack_notify_icon_rect_lresult, parse_appbar_msg_data, parse_notify_icon_rect_query,
    parse_shell_tray_data, unpack_notify_icon_rect_lresult, AppBarMsgLayout,
    ParsedAppBarMsgData, ParsedNotifyIconPacket, ParsedNotifyIconRectQuery, TaskbandBadge,
    TaskbandProgress, TrayGuid, TrayIconRecord, TrayIconStore, TrayRectPart, NIF_GUID, NIF_ICON,
    NIF_INFO, NIF_MESSAGE, NIF_REALTIME, NIF_SHOWTIP, NIF_STATE, NIF_TIP, NIM_ADD, NIM_DELETE,
    NIM_MODIFY, NIM_SETFOCUS, NIM_SETVERSION, NIS_HIDDEN, NIS_SHAREDICON, NOTIFYICON_VERSION_3,
    NOTIFYICON_VERSION_4, SHELLTRAYDATA_SIGNATURE, TRAY_FLASH_MIN_TOGGLES, TRAY_FLASH_WINDOW_MS,
};
pub use window_classify::{
    evaluate_fullscreen_window, is_display_covered_by_fullscreen,
    merge_high_zband_fullscreen_candidates, rect_covers_display, FullscreenCandidate,
    FullscreenVerdict, WS_CAPTION_BIT, WS_EX_APPWINDOW_BIT, WS_EX_LAYERED_BIT,
    WS_EX_NOACTIVATE_BIT, WS_EX_TOOLWINDOW_BIT, WS_EX_TOPMOST_BIT, WS_EX_TRANSPARENT_BIT,
    WS_THICKFRAME_BIT,
};
