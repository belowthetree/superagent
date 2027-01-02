use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
#[cfg(not(windows))]
use std::sync::Arc;

/// Lock-free atomic state shared between `explorer-queue` and `tray-proxy`.
/// Strictly zero shared mutexes or synchronous wait channels to prevent SHAppBarMessage deadlocks.
#[derive(Debug, Default)]
pub struct ShellTrayAtomics {
    pub taskbar_hidden: AtomicBool,
    pub real_explorer_tray: AtomicUsize,
    pub real_explorer_pid: AtomicU32,
}

impl ShellTrayAtomics {
    pub fn set_taskbar_hidden(&self, hidden: bool) {
        self.taskbar_hidden.store(hidden, Ordering::Release);
    }

    pub fn set_real_explorer(&self, hwnd: usize, pid: u32) {
        self.real_explorer_tray.store(hwnd, Ordering::Release);
        self.real_explorer_pid.store(pid, Ordering::Release);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TaskbarModeArg {
    Native,
    Autohide,
    Immersive,
}

impl TaskbarModeArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Autohide => "autohide",
            Self::Immersive => "immersive",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AppBarEdge {
    #[default]
    Top,
    Bottom,
}

impl AppBarEdge {
    pub fn from_str_lossy(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("bottom") => Self::Bottom,
            _ => Self::Top,
        }
    }
}

pub fn compute_appbar_target_rect(
    rect_px: sa_core::RectPx,
    edge: AppBarEdge,
) -> sa_core::RectPx {
    let height_px = (rect_px.bottom - rect_px.top).max(16);
    match edge {
        AppBarEdge::Top => sa_core::RectPx {
            left: rect_px.left,
            top: rect_px.top,
            right: rect_px.right,
            bottom: rect_px.top + height_px,
        },
        AppBarEdge::Bottom => sa_core::RectPx {
            left: rect_px.left,
            top: rect_px.bottom - height_px,
            right: rect_px.right,
            bottom: rect_px.bottom,
        },
    }
}

pub trait ExplorerQueueCallbacks: Send + Sync + 'static {
    fn on_appbar_notify(&self, display_id: String, code: u32, lparam: i64);
    fn on_taskbar_status(&self, status: sa_protocol::messages::TaskbarMirrorState);
    fn on_tray_corner_hover(&self);
    fn on_display_change(&self) {}
}

#[cfg(windows)]
mod imp {
    use super::{
        compute_appbar_target_rect, AppBarEdge, ExplorerQueueCallbacks, ShellTrayAtomics,
        TaskbarModeArg,
    };
    use sa_core::{
        compute_follow_room_moves, ModifiedTaskbarWindow, RectPx, TaskbarTakeoverLedger,
        TaskbarVisibilityDetail, WindowRoomCandidate, TASKBAR_LEDGER_SCHEMA_VERSION,
    };
    use sa_protocol::messages::{AppBarMirrorEntry, TaskbarMirrorState};
    use std::collections::{HashMap, VecDeque};
    use std::ffi::c_void;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
    };
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, MONITORINFO,
        MONITOR_DEFAULTTOPRIMARY,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, SetEvent,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_LBUTTON, VK_MBUTTON, VK_RBUTTON,
    };
    use windows::Win32::UI::Shell::{
        SHAppBarMessage, ABE_BOTTOM, ABE_TOP, ABM_GETSTATE, ABM_NEW, ABM_QUERYPOS, ABM_REMOVE,
        ABM_SETPOS, ABM_SETSTATE, ABS_AUTOHIDE, APPBARDATA,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows,
        GetClassNameW, GetCursorPos, GetForegroundWindow, GetLayeredWindowAttributes, GetPropW,
        GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow,
        IsWindowVisible, IsZoomed, MsgWaitForMultipleObjectsEx, PeekMessageW, RegisterClassW,
        RegisterWindowMessageW, RemovePropW, SendNotifyMessageW, SetPropW, SetWindowLongPtrW,
        SetWindowPos, ShowWindow, ShowWindowAsync, SystemParametersInfoW, TranslateMessage,
        GWL_EXSTYLE, GWL_STYLE, HWND_BROADCAST, LAYERED_WINDOW_ATTRIBUTES_FLAGS, LWA_ALPHA, MSG,
        MWMO_INPUTAVAILABLE, PM_REMOVE, QS_ALLINPUT, SPI_GETWORKAREA, SWP_ASYNCWINDOWPOS,
        SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOW,
        SW_SHOWNA, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WM_USER, WNDCLASSW, WS_CAPTION,
        WS_EX_LAYERED, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP, WS_THICKFRAME,
    };

    const WM_USER_APPBAR: u32 = WM_USER + 101;
    const TASKBAR_CLEAR_PROP: PCWSTR = w!("Superagent.TaskbarClear");
    const APPBAR_WND_CLASS: PCWSTR = w!("SuperagentNativeAppBarHost");
    const SENTINEL_PRESENT: usize = 1;
    const SENTINEL_ORIG_LAYERED: usize = 2;
    const SENTINEL_ORIG_TRANSPARENT: usize = 4;

    const WM_SETTINGCHANGE_MSG: u32 = 0x001A;
    const WM_DISPLAYCHANGE_MSG: u32 = 0x007E;
    const SPI_SETWORKAREA_ID: u32 = 0x002F;

    #[derive(Debug, Clone)]
    pub struct ExplorerTaskbar {
        pub hwnd: HWND,
        pub is_primary: bool,
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn ledger_path(userdata_dir: &str) -> PathBuf {
        Path::new(userdata_dir).join(".taskbar-takeover.json")
    }

    pub fn read_ledger(userdata_dir: &str) -> Option<TaskbarTakeoverLedger> {
        let path = ledger_path(userdata_dir);
        let raw = fs::read_to_string(path).ok()?;
        TaskbarTakeoverLedger::from_json_str(&raw)
    }

    fn write_ledger_atomic(userdata_dir: &str, ledger: &TaskbarTakeoverLedger) -> Result<(), String> {
        let path = ledger_path(userdata_dir);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create ledger dir: {e}"))?;
        }
        let tmp = path.with_extension("json.tmp");
        let data = ledger
            .to_json_string()
            .map_err(|e| format!("serialize ledger: {e}"))?;
        fs::write(&tmp, data).map_err(|e| format!("write ledger tmp: {e}"))?;
        fs::rename(&tmp, &path).map_err(|e| format!("rename ledger: {e}"))?;
        Ok(())
    }

    fn remove_ledger(userdata_dir: &str) {
        let _ = fs::remove_file(ledger_path(userdata_dir));
    }

    fn get_window_class(hwnd: HWND) -> String {
        let mut buf = [0u16; 96];
        let len = unsafe { GetClassNameW(hwnd, &mut buf) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn is_explorer_pid(pid: u32) -> bool {
        if pid == 0 {
            return false;
        }
        unsafe {
            let Ok(proc_h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
                return false;
            };
            let mut buf = [0u16; 512];
            let mut size = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(
                proc_h,
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(buf.as_mut_ptr()),
                &mut size,
            )
            .is_ok();
            let _ = CloseHandle(proc_h);
            if !ok || size == 0 {
                return false;
            }
            let exe = String::from_utf16_lossy(&buf[..size as usize]).to_ascii_lowercase();
            exe.ends_with("\\explorer.exe")
        }
    }

    /// Enumerates real Explorer taskbars strictly by class + PID != self + exe == explorer.exe.
    /// NEVER calls FindWindowW("Shell_TrayWnd", NULL) so tray-proxy cannot self-deadlock.
    pub fn enum_explorer_taskbars() -> Vec<ExplorerTaskbar> {
        struct Ctx {
            self_pid: u32,
            out: Vec<ExplorerTaskbar>,
        }
        unsafe extern "system" fn proc_cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
            let ctx = &mut *(lparam.0 as *mut Ctx);
            let cls = get_window_class(hwnd);
            let is_primary = cls == "Shell_TrayWnd";
            let is_secondary = cls == "Shell_SecondaryTrayWnd";
            if !is_primary && !is_secondary {
                return true.into();
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == 0 || pid == ctx.self_pid || !is_explorer_pid(pid) {
                return true.into();
            }
            ctx.out.push(ExplorerTaskbar { hwnd, is_primary });
            true.into()
        }
        let mut ctx = Ctx {
            self_pid: unsafe { GetCurrentProcessId() },
            out: Vec::new(),
        };
        unsafe {
            let _ = EnumWindows(Some(proc_cb), LPARAM(&mut ctx as *mut Ctx as isize));
        }
        ctx.out
    }

    pub fn get_primary_explorer_taskbar() -> Option<HWND> {
        enum_explorer_taskbars()
            .into_iter()
            .find(|t| t.is_primary)
            .map(|t| t.hwnd)
    }

    fn get_work_area_rect() -> Option<RectPx> {
        let mut rc = RECT::default();
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                Some(&mut rc as *mut RECT as *mut c_void),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
            .is_ok()
        };
        if !ok {
            return None;
        }
        Some(RectPx {
            left: rc.left,
            top: rc.top,
            right: rc.right,
            bottom: rc.bottom,
        })
    }

    fn read_taskbar_auto_hide_state(primary_tray: HWND) -> Option<u32> {
        if primary_tray.0.is_null() {
            return None;
        }
        let mut abd = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: primary_tray,
            ..Default::default()
        };
        let state = unsafe { SHAppBarMessage(ABM_GETSTATE, &mut abd) };
        Some((state & 0xFFFF_FFFF) as u32)
    }

    fn set_taskbar_auto_hide_state(primary_tray: HWND, state_flags: u32) -> bool {
        if primary_tray.0.is_null() {
            return false;
        }
        if let Some(cur) = read_taskbar_auto_hide_state(primary_tray) {
            if (cur & ABS_AUTOHIDE) == (state_flags & ABS_AUTOHIDE) {
                return true;
            }
        }
        let mut abd = APPBARDATA {
            cbSize: std::mem::size_of::<APPBARDATA>() as u32,
            hWnd: primary_tray,
            lParam: LPARAM(state_flags as isize),
            ..Default::default()
        };
        unsafe {
            SHAppBarMessage(ABM_SETSTATE, &mut abd);
        }
        true
    }

    fn read_effective_alpha(hwnd: HWND) -> (bool, bool, Option<u8>) {
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
            let layered = (ex_style & (WS_EX_LAYERED.0 as usize)) != 0;
            let click_through = (ex_style & (WS_EX_TRANSPARENT.0 as usize)) != 0;
            let alpha = if layered {
                let mut a: u8 = 255;
                let mut flags = LAYERED_WINDOW_ATTRIBUTES_FLAGS(0);
                if GetLayeredWindowAttributes(hwnd, None, Some(&mut a), Some(&mut flags)).is_ok()
                    && (flags.0 & LWA_ALPHA.0) != 0
                {
                    Some(a)
                } else {
                    None
                }
            } else {
                None
            };
            (layered, click_through, alpha)
        }
    }

    fn is_already_transparent_passthrough(hwnd: HWND) -> bool {
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() || !IsWindowVisible(hwnd).as_bool() {
                return false;
            }
            let prop_val = GetPropW(hwnd, TASKBAR_CLEAR_PROP).0 as usize;
            if (prop_val & SENTINEL_PRESENT) == 0 {
                return false;
            }
            let (layered, click_through, alpha) = read_effective_alpha(hwnd);
            layered && click_through && alpha == Some(0)
        }
    }

    fn make_window_transparent_passthrough(hwnd: HWND) -> ModifiedTaskbarWindow {
        unsafe {
            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
            let existing_prop = GetPropW(hwnd, TASKBAR_CLEAR_PROP).0 as usize;
            let (orig_layered, orig_transparent) = if (existing_prop & SENTINEL_PRESENT) != 0 {
                (
                    (existing_prop & SENTINEL_ORIG_LAYERED) != 0,
                    (existing_prop & SENTINEL_ORIG_TRANSPARENT) != 0,
                )
            } else {
                let ol = (ex_style & (WS_EX_LAYERED.0 as usize)) != 0;
                let ot = (ex_style & (WS_EX_TRANSPARENT.0 as usize)) != 0;
                let mask = SENTINEL_PRESENT
                    | if ol { SENTINEL_ORIG_LAYERED } else { 0 }
                    | if ot { SENTINEL_ORIG_TRANSPARENT } else { 0 };
                let _ = SetPropW(hwnd, TASKBAR_CLEAR_PROP, Some(windows::Win32::Foundation::HANDLE(mask as *mut c_void)));
                (ol, ot)
            };

            // Idempotent: avoid SW_HIDE -> SW_SHOWNA flicker during shell.rebootHost or duplicate calls.
            if is_already_transparent_passthrough(hwnd) {
                return ModifiedTaskbarWindow {
                    hwnd: hwnd.0 as usize as u64,
                    orig_layered,
                    orig_transparent,
                };
            }

            let _ = ShowWindowAsync(hwnd, SW_HIDE);
            let target_ex = ex_style | (WS_EX_LAYERED.0 as usize) | (WS_EX_TRANSPARENT.0 as usize);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, target_ex as isize);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            let _ = windows::Win32::UI::WindowsAndMessaging::SetLayeredWindowAttributes(
                hwnd,
                COLORREF(0),
                0,
                LWA_ALPHA,
            );
            // Keep logical existence alive so IME / keyboard layout switching remains healthy.
            let _ = ShowWindowAsync(hwnd, SW_SHOWNA);

            ModifiedTaskbarWindow {
                hwnd: hwnd.0 as usize as u64,
                orig_layered,
                orig_transparent,
            }
        }
    }

    fn restore_single_taskbar(
        hwnd: HWND,
        ledger_entry: Option<&ModifiedTaskbarWindow>,
        sync_show: bool,
    ) {
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return;
            }
            let prop_val = GetPropW(hwnd, TASKBAR_CLEAR_PROP).0 as usize;
            let (orig_layered, orig_transparent) = if (prop_val & SENTINEL_PRESENT) != 0 {
                (
                    (prop_val & SENTINEL_ORIG_LAYERED) != 0,
                    (prop_val & SENTINEL_ORIG_TRANSPARENT) != 0,
                )
            } else if let Some(entry) = ledger_entry {
                (entry.orig_layered, entry.orig_transparent)
            } else {
                (false, false)
            };

            // Reset alpha to opaque before stripping layered style.
            let _ = windows::Win32::UI::WindowsAndMessaging::SetLayeredWindowAttributes(
                hwnd,
                COLORREF(0),
                255,
                LWA_ALPHA,
            );

            let mut ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
            if orig_layered {
                ex_style |= WS_EX_LAYERED.0 as usize;
            } else {
                ex_style &= !(WS_EX_LAYERED.0 as usize);
            }
            if orig_transparent {
                ex_style |= WS_EX_TRANSPARENT.0 as usize;
            } else {
                ex_style &= !(WS_EX_TRANSPARENT.0 as usize);
            }
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex_style as isize);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            let _ = RemovePropW(hwnd, TASKBAR_CLEAR_PROP);
            if sync_show {
                let _ = ShowWindow(hwnd, SW_SHOW);
            } else {
                let _ = ShowWindowAsync(hwnd, SW_SHOW);
            }
        }
    }

    pub fn has_any_cleared_taskbar_prop() -> bool {
        for t in enum_explorer_taskbars() {
            let prop_val = unsafe { GetPropW(t.hwnd, TASKBAR_CLEAR_PROP).0 as usize };
            if (prop_val & SENTINEL_PRESENT) != 0 {
                return true;
            }
        }
        false
    }

    pub fn inspect_primary_taskbar_visibility() -> TaskbarVisibilityDetail {
        let Some(hwnd) = get_primary_explorer_taskbar() else {
            return TaskbarVisibilityDetail::new(false, None, false);
        };
        let hwnd_visible = unsafe { IsWindowVisible(hwnd).as_bool() };
        let (_layered, click_through, alpha) = read_effective_alpha(hwnd);
        TaskbarVisibilityDetail::new(hwnd_visible, alpha, click_through)
    }

    fn run_follow_room(old_work: Option<RectPx>, new_work: Option<RectPx>) {
        let (Some(old_w), Some(new_w)) = (old_work, new_work) else {
            return;
        };
        if old_w == new_w {
            return;
        }
        let mut candidates = Vec::new();
        struct EnumCtx<'a> {
            self_pid: u32,
            out: &'a mut Vec<WindowRoomCandidate>,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
            let ctx = &mut *(lparam.0 as *mut EnumCtx<'_>);
            if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
                return true.into();
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == ctx.self_pid {
                return true.into();
            }
            let cls = get_window_class(hwnd);
            let is_shell = matches!(
                cls.as_str(),
                "Shell_TrayWnd" | "Shell_SecondaryTrayWnd" | "Progman" | "WorkerW"
            );
            let mut rc = RECT::default();
            if GetWindowRect(hwnd, &mut rc).is_err() {
                return true.into();
            }
            let is_maximized = IsZoomed(hwnd).as_bool();
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
            let is_fullscreen = (style & WS_CAPTION.0) != WS_CAPTION.0
                && (style & WS_THICKFRAME.0) == 0;
            ctx.out.push(WindowRoomCandidate {
                hwnd: hwnd.0 as usize as u64,
                rect: RectPx {
                    left: rc.left,
                    top: rc.top,
                    right: rc.right,
                    bottom: rc.bottom,
                },
                is_maximized,
                is_fullscreen,
                is_visible: true,
                is_minimized: false,
                is_shell,
            });
            true.into()
        }
        let mut ctx = EnumCtx {
            self_pid: unsafe { GetCurrentProcessId() },
            out: &mut candidates,
        };
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut EnumCtx<'_> as isize));
        }
        let hwnds = compute_follow_room_moves(old_w, new_w, &candidates, 4);
        let w = (new_w.right - new_w.left).max(1);
        let h = (new_w.bottom - new_w.top).max(1);
        for raw in hwnds {
            unsafe {
                let _ = SetWindowPos(
                    HWND(raw as usize as *mut c_void),
                    None,
                    new_w.left,
                    new_w.top,
                    w,
                    h,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                );
            }
        }
    }

    fn settle_workarea(primary_tray: Option<HWND>, target_auto_hide_state: Option<u32>) {
        // Non-blocking broadcast so hung top-level windows cannot stall taskbar restoration.
        unsafe {
            let _ = SendNotifyMessageW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE_MSG,
                WPARAM(SPI_SETWORKAREA_ID as usize),
                LPARAM(0),
            );
        }
        // Only bounce 0 -> ABS_AUTOHIDE when target is auto-hide, tray is stuck onscreen,
        // and the cursor is NOT hovering over it. Always-visible restores skip unnecessary bounce.
        if let (Some(tray), Some(target_state)) = (primary_tray, target_auto_hide_state) {
            if (target_state & ABS_AUTOHIDE) == 0 {
                set_taskbar_auto_hide_state(tray, target_state);
                return;
            }
            let stuck_onscreen_and_unhovered = unsafe {
                let mut tray_rc = RECT::default();
                if GetWindowRect(tray, &mut tray_rc).is_err() {
                    false
                } else {
                    let hmon = MonitorFromWindow(tray, MONITOR_DEFAULTTOPRIMARY);
                    let mut mi = MONITORINFO {
                        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                        ..Default::default()
                    };
                    if GetMonitorInfoW(hmon, &mut mi).as_bool() {
                        let m = mi.rcMonitor;
                        let ov_w = tray_rc.right.min(m.right) - tray_rc.left.max(m.left);
                        let ov_h = tray_rc.bottom.min(m.bottom) - tray_rc.top.max(m.top);
                        let stuck = ov_w > 8 && ov_h > 8;
                        let mut pt = POINT::default();
                        let cursor_over = if GetCursorPos(&mut pt).is_ok() {
                            pt.x >= tray_rc.left
                                && pt.x < tray_rc.right
                                && pt.y >= tray_rc.top
                                && pt.y < tray_rc.bottom
                        } else {
                            false
                        };
                        stuck && !cursor_over
                    } else {
                        false
                    }
                }
            };
            if stuck_onscreen_and_unhovered {
                set_taskbar_auto_hide_state(tray, target_state & !ABS_AUTOHIDE);
                set_taskbar_auto_hide_state(tray, target_state);
            }
        }
    }

    /// Used by `--watch` and `--restore` to recover taskbars without restarting any process.
    /// Returns `Ok(true)` if restored or nothing needed, `Ok(false)` if Explorer taskbar is missing.
    pub fn restore_from_ledger_or_props(userdata_dir: &str) -> Result<bool, String> {
        let ledger = read_ledger(userdata_dir);
        let trays = enum_explorer_taskbars();
        if trays.is_empty() {
            // Explorer is still restarting; caller may retry.
            return Ok(ledger.is_none());
        }
        let has_props = trays.iter().any(|t| unsafe {
            (GetPropW(t.hwnd, TASKBAR_CLEAR_PROP).0 as usize & SENTINEL_PRESENT) != 0
        });
        if ledger.is_none() && !has_props {
            return Ok(true);
        }

        let old_work = get_work_area_rect();
        for tray in &trays {
            let entry = ledger.as_ref().and_then(|l| {
                let key = tray.hwnd.0 as usize as u64;
                l.modified_windows.iter().find(|m| m.hwnd == key)
            });
            restore_single_taskbar(tray.hwnd, entry, true);
        }

        let primary_tray = trays.iter().find(|t| t.is_primary).map(|t| t.hwnd);
        let settle_target = ledger
            .as_ref()
            .filter(|l| l.auto_hide_changed_by_us)
            .map(|l| l.prev_auto_hide_state);
        if let (Some(target_state), Some(primary)) = (settle_target, primary_tray) {
            set_taskbar_auto_hide_state(primary, target_state);
        }
        settle_workarea(primary_tray, settle_target);
        let new_work = get_work_area_rect();
        run_follow_room(old_work, new_work);
        remove_ledger(userdata_dir);
        Ok(true)
    }

    struct ManagedAppBar {
        display_id: String,
        host_hwnd: HWND,
        external_hwnd: Option<u64>,
        edge: AppBarEdge,
        rect_px: RectPx,
    }

    enum QueueCmd {
        ApplyTaskbarMode {
            mode: TaskbarModeArg,
            reply: tokio::sync::oneshot::Sender<TaskbarMirrorState>,
        },
        RehideIfImmersive {
            reply: tokio::sync::oneshot::Sender<bool>,
        },
        RestoreTaskbar {
            remove_appbars: bool,
            reply: tokio::sync::oneshot::Sender<TaskbarMirrorState>,
        },
        GetTaskbarStatus {
            reply: tokio::sync::oneshot::Sender<TaskbarMirrorState>,
        },
        RegisterAppBar {
            display_id: String,
            rect_px: RectPx,
            edge: AppBarEdge,
            reply: tokio::sync::oneshot::Sender<Result<RectPx, String>>,
        },
        UnregisterAppBar {
            display_id: String,
            reply: tokio::sync::oneshot::Sender<bool>,
        },
        UnregisterAllAppBars {
            reply: tokio::sync::oneshot::Sender<bool>,
        },
        TrackExternalAppBar {
            display_id: String,
            hwnd: u64,
        },
        UntrackExternalAppBar {
            hwnd: u64,
        },
        ClearExternalAppBars,
        GetAppBars {
            reply: tokio::sync::oneshot::Sender<Vec<AppBarMirrorEntry>>,
        },
        Stop,
    }

    struct SharedQueueState {
        cmds: Mutex<VecDeque<QueueCmd>>,
        wake_evt: windows::Win32::Foundation::HANDLE,
        snapshot: Mutex<TaskbarMirrorState>,
    }

    unsafe impl Send for SharedQueueState {}
    unsafe impl Sync for SharedQueueState {}

    struct ThreadCtx {
        callbacks: Arc<dyn ExplorerQueueCallbacks>,
        userdata_dir: String,
        has_shell_lock: bool,
        taskbar_created_msg: u32,
        mode: TaskbarModeArg,
        flags_read: bool,
        prev_auto_hide_state: u32,
        auto_hide_changed_by_us: bool,
        taskbar_hidden_by_us: bool,
        modified_windows: Vec<ModifiedTaskbarWindow>,
        message: String,
        appbars: HashMap<String, ManagedAppBar>,
        hwnd_to_display: HashMap<usize, String>,
        external_appbars: Vec<(String, u64)>,
        last_corner_emit_tick: u64,
        corner_hover_start_tick: u64,
        corner_needs_leave: bool,
        last_rehide_tick: u64,
        cached_primary_tray: Option<HWND>,
        cached_primary_monitor: Option<RECT>,
        atomics: Arc<ShellTrayAtomics>,
        shared: Arc<SharedQueueState>,
    }

    thread_local! {
        static ACTIVE_THREAD_CTX: std::cell::Cell<*mut ThreadCtx> = const { std::cell::Cell::new(std::ptr::null_mut()) };
    }

    unsafe extern "system" fn appbar_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let ctx_ptr = ACTIVE_THREAD_CTX.with(|c| c.get());
        if !ctx_ptr.is_null() {
            let ctx = &mut *ctx_ptr;
            if msg == WM_USER_APPBAR {
                if let Some(display_id) = ctx.hwnd_to_display.get(&(hwnd.0 as usize)).cloned() {
                    let code = (wparam.0 & 0xFFFF_FFFF) as u32;
                    ctx.callbacks.on_appbar_notify(display_id, code, lparam.0 as i64);
                }
                return LRESULT(0);
            }
            if ctx.taskbar_created_msg != 0 && msg == ctx.taskbar_created_msg {
                if ctx.has_shell_lock && ctx.mode == TaskbarModeArg::Immersive && ctx.taskbar_hidden_by_us {
                    ctx.rehide_taskbars_on_explorer_restart();
                }
                return LRESULT(0);
            }
            if msg == WM_DISPLAYCHANGE_MSG {
                ctx.cached_primary_monitor = None;
                ctx.cached_primary_tray = None;
                ctx.callbacks.on_display_change();
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    impl ThreadCtx {
        fn build_state(&self) -> TaskbarMirrorState {
            let visibility = inspect_primary_taskbar_visibility();
            let auto_hide_active = self.mode == TaskbarModeArg::Autohide
                || get_primary_explorer_taskbar()
                    .and_then(read_taskbar_auto_hide_state)
                    .map(|s| (s & ABS_AUTOHIDE) != 0)
                    .unwrap_or(false);
            TaskbarMirrorState {
                mode: self.mode.as_str().to_string(),
                taskbar_hidden: self.taskbar_hidden_by_us,
                auto_hide_active,
                auto_hide_changed_by_us: self.auto_hide_changed_by_us,
                prev_auto_hide_state: self.prev_auto_hide_state,
                visibility,
                message: self.message.clone(),
            }
        }

        fn publish_state(&self) {
            let state = self.build_state();
            if let Ok(mut guard) = self.shared.snapshot.lock() {
                *guard = state.clone();
            }
            self.callbacks.on_taskbar_status(state);
        }

        fn ensure_pre_takeover_read(&mut self) {
            if self.flags_read {
                return;
            }
            if let Some(saved) = read_ledger(&self.userdata_dir) {
                self.prev_auto_hide_state = saved.prev_auto_hide_state;
                if saved.auto_hide_changed_by_us {
                    self.auto_hide_changed_by_us = true;
                }
                if saved.taskbar_hidden_by_us {
                    self.taskbar_hidden_by_us = true;
                }
                if !saved.modified_windows.is_empty() {
                    self.modified_windows = saved.modified_windows;
                }
                self.flags_read = true;
                return;
            }
            if let Some(primary) = get_primary_explorer_taskbar() {
                if let Some(state) = read_taskbar_auto_hide_state(primary) {
                    self.prev_auto_hide_state = state;
                }
            }
            self.flags_read = true;
        }

        fn persist_ledger(&self) {
            let ledger = TaskbarTakeoverLedger {
                schema_version: TASKBAR_LEDGER_SCHEMA_VERSION,
                prev_auto_hide_state: self.prev_auto_hide_state,
                auto_hide_changed_by_us: self.auto_hide_changed_by_us,
                taskbar_hidden_by_us: self.taskbar_hidden_by_us,
                modified_windows: self.modified_windows.clone(),
                pid: unsafe { GetCurrentProcessId() },
                ts: now_ms(),
            };
            let _ = write_ledger_atomic(&self.userdata_dir, &ledger);
        }

        fn refresh_primary_cache(&mut self, trays: &[ExplorerTaskbar]) {
            let primary = trays.iter().find(|t| t.is_primary).map(|t| t.hwnd);
            self.cached_primary_tray = primary;
            let mut pid = 0u32;
            if let Some(h) = primary {
                unsafe {
                    GetWindowThreadProcessId(h, Some(&mut pid));
                }
                self.atomics.set_real_explorer(h.0 as usize, pid);
            } else {
                self.atomics.set_real_explorer(0, 0);
            }
            let hmon = unsafe {
                match primary {
                    Some(h) => MonitorFromWindow(h, MONITOR_DEFAULTTOPRIMARY),
                    None => MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY),
                }
            };
            let mut mi = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if unsafe { GetMonitorInfoW(hmon, &mut mi).as_bool() } {
                self.cached_primary_monitor = Some(mi.rcMonitor);
            }
        }

        fn rehide_taskbars_on_explorer_restart(&mut self) {
            if !self.has_shell_lock {
                return;
            }
            let trays = enum_explorer_taskbars();
            self.refresh_primary_cache(&trays);
            if let Some(primary) = trays.iter().find(|t| t.is_primary) {
                if let Some(state) = read_taskbar_auto_hide_state(primary.hwnd) {
                    if (state & ABS_AUTOHIDE) == 0 {
                        set_taskbar_auto_hide_state(primary.hwnd, state | ABS_AUTOHIDE);
                        self.auto_hide_changed_by_us = true;
                    }
                }
            }
            self.modified_windows = trays
                .iter()
                .map(|t| make_window_transparent_passthrough(t.hwnd))
                .collect();
            self.persist_ledger();
            self.publish_state();
        }

        fn apply_mode(&mut self, mode: TaskbarModeArg) -> TaskbarMirrorState {
            if !self.has_shell_lock {
                self.mode = mode;
                self.message = "read-only mode (shell takeover lock held by another instance)".into();
                let st = self.build_state();
                self.publish_state();
                return st;
            }

            let trays = enum_explorer_taskbars();
            self.refresh_primary_cache(&trays);
            match mode {
                TaskbarModeArg::Immersive => {
                    self.ensure_pre_takeover_read();
                    // Write ledger BEFORE mutating Explorer taskbar so --watch always knows original state.
                    let prelim = TaskbarTakeoverLedger {
                        schema_version: TASKBAR_LEDGER_SCHEMA_VERSION,
                        prev_auto_hide_state: self.prev_auto_hide_state,
                        auto_hide_changed_by_us: self.auto_hide_changed_by_us
                            || (self.prev_auto_hide_state & ABS_AUTOHIDE) == 0,
                        taskbar_hidden_by_us: true,
                        modified_windows: self.modified_windows.clone(),
                        pid: unsafe { GetCurrentProcessId() },
                        ts: now_ms(),
                    };
                    let _ = write_ledger_atomic(&self.userdata_dir, &prelim);

                    if (self.prev_auto_hide_state & ABS_AUTOHIDE) == 0 {
                        if let Some(primary) = trays.iter().find(|t| t.is_primary) {
                            if set_taskbar_auto_hide_state(
                                primary.hwnd,
                                self.prev_auto_hide_state | ABS_AUTOHIDE,
                            ) {
                                self.auto_hide_changed_by_us = true;
                            }
                        }
                    }

                    self.modified_windows = trays
                        .iter()
                        .map(|t| make_window_transparent_passthrough(t.hwnd))
                        .collect();
                    self.mode = TaskbarModeArg::Immersive;
                    self.taskbar_hidden_by_us = true;
                    self.atomics.set_taskbar_hidden(true);
                    self.message = "rust-native · transparent click-through taskbar keep-alive active".into();
                    self.persist_ledger();
                }
                TaskbarModeArg::Autohide => {
                    self.ensure_pre_takeover_read();
                    let was_hidden = self.taskbar_hidden_by_us;
                    if (self.prev_auto_hide_state & ABS_AUTOHIDE) == 0 {
                        if let Some(primary) = trays.iter().find(|t| t.is_primary) {
                            if set_taskbar_auto_hide_state(
                                primary.hwnd,
                                self.prev_auto_hide_state | ABS_AUTOHIDE,
                            ) {
                                self.auto_hide_changed_by_us = true;
                            }
                        }
                    }
                    self.mode = TaskbarModeArg::Autohide;
                    self.taskbar_hidden_by_us = false;
                    self.atomics.set_taskbar_hidden(false);
                    self.corner_hover_start_tick = 0;
                    self.corner_needs_leave = false;
                    if was_hidden {
                        for tray in &trays {
                            let key = tray.hwnd.0 as usize as u64;
                            let entry = self.modified_windows.iter().find(|m| m.hwnd == key);
                            restore_single_taskbar(tray.hwnd, entry, false);
                        }
                        self.modified_windows.clear();
                    }
                    if self.auto_hide_changed_by_us {
                        self.persist_ledger();
                    } else {
                        remove_ledger(&self.userdata_dir);
                    }
                    self.message = "rust-native · taskbar auto-hide active".into();
                }
                TaskbarModeArg::Native => {
                    return self.restore(false);
                }
            }

            let state = self.build_state();
            self.publish_state();
            state
        }

        fn restore(&mut self, remove_appbars: bool) -> TaskbarMirrorState {
            if !self.has_shell_lock {
                let st = self.build_state();
                return st;
            }
            if !self.flags_read {
                self.ensure_pre_takeover_read();
            }
            if remove_appbars {
                self.unregister_all_appbars();
            }
            let old_work = get_work_area_rect();
            let trays = enum_explorer_taskbars();
            let was_hidden = self.taskbar_hidden_by_us || has_any_cleared_taskbar_prop();
            let did_change_ah = self.auto_hide_changed_by_us;
            let prev_ah = self.prev_auto_hide_state;

            if was_hidden {
                for tray in &trays {
                    let key = tray.hwnd.0 as usize as u64;
                    let entry = self.modified_windows.iter().find(|m| m.hwnd == key);
                    restore_single_taskbar(tray.hwnd, entry, true);
                }
            }
            let mut ah_restored = !did_change_ah;
            let primary_tray = trays.iter().find(|t| t.is_primary).map(|t| t.hwnd);
            if did_change_ah {
                if let Some(primary) = primary_tray {
                    ah_restored = set_taskbar_auto_hide_state(primary, prev_ah);
                }
            }
            self.mode = TaskbarModeArg::Native;
            self.taskbar_hidden_by_us = false;
            self.atomics.set_taskbar_hidden(false);
            self.corner_hover_start_tick = 0;
            self.corner_needs_leave = false;
            self.modified_windows.clear();
            if was_hidden || did_change_ah {
                settle_workarea(primary_tray, did_change_ah.then_some(prev_ah));
                let new_work = get_work_area_rect();
                run_follow_room(old_work, new_work);
            }
            if !did_change_ah || ah_restored {
                remove_ledger(&self.userdata_dir);
            }
            self.auto_hide_changed_by_us = false;
            self.flags_read = false;
            self.message = "rust-native · native taskbar restored".into();
            let state = self.build_state();
            self.publish_state();
            state
        }

        fn ensure_host_window(&mut self, display_id: &str) -> Result<HWND, String> {
            if let Some(existing) = self.appbars.get(display_id) {
                return Ok(existing.host_hwnd);
            }
            // Red Line 1: Real hidden top-level WS_POPUP | WS_EX_TOOLWINDOW window (NEVER HWND_MESSAGE).
            let hinst = unsafe { GetModuleHandleW(None) }.map_err(|e| format!("GetModuleHandleW: {e}"))?;
            let hwnd = unsafe {
                CreateWindowExW(
                    WS_EX_TOOLWINDOW,
                    APPBAR_WND_CLASS,
                    w!(""),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    Some(hinst.into()),
                    None,
                )
            }
            .map_err(|e| format!("CreateWindowExW appbar host: {e}"))?;
            self.hwnd_to_display.insert(hwnd.0 as usize, display_id.to_string());
            Ok(hwnd)
        }

        fn register_appbar(
            &mut self,
            display_id: String,
            rect_px: RectPx,
            edge: AppBarEdge,
        ) -> Result<RectPx, String> {
            if !self.has_shell_lock {
                return Ok(compute_appbar_target_rect(rect_px, edge));
            }
            if let Some(existing) = self.appbars.get(&display_id) {
                if existing.edge != edge {
                    self.unregister_appbar(&display_id);
                }
            }
            let target_rect = compute_appbar_target_rect(rect_px, edge);
            let height_px = (target_rect.bottom - target_rect.top).max(16);
            let win_edge = match edge {
                AppBarEdge::Top => ABE_TOP,
                AppBarEdge::Bottom => ABE_BOTTOM,
            };
            let already = self.appbars.contains_key(&display_id);
            let host_hwnd = self.ensure_host_window(&display_id)?;
            let mut abd = APPBARDATA {
                cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                hWnd: host_hwnd,
                uCallbackMessage: WM_USER_APPBAR,
                uEdge: win_edge,
                rc: RECT {
                    left: target_rect.left,
                    top: target_rect.top,
                    right: target_rect.right,
                    bottom: target_rect.bottom,
                },
                lParam: LPARAM(0),
            };
            unsafe {
                if !already {
                    SHAppBarMessage(ABM_NEW, &mut abd);
                }
                SHAppBarMessage(ABM_QUERYPOS, &mut abd);
                abd.rc.left = target_rect.left;
                abd.rc.right = target_rect.right;
                match edge {
                    AppBarEdge::Top => {
                        abd.rc.bottom = abd.rc.top + height_px;
                    }
                    AppBarEdge::Bottom => {
                        abd.rc.top = abd.rc.bottom - height_px;
                    }
                }
                SHAppBarMessage(ABM_SETPOS, &mut abd);
            }
            let final_rect = RectPx {
                left: abd.rc.left,
                top: abd.rc.top,
                right: abd.rc.right,
                bottom: abd.rc.bottom,
            };
            self.appbars.insert(
                display_id.clone(),
                ManagedAppBar {
                    display_id,
                    host_hwnd,
                    external_hwnd: None,
                    edge,
                    rect_px: final_rect,
                },
            );
            Ok(final_rect)
        }

        fn unregister_appbar(&mut self, display_id: &str) -> bool {
            let Some(entry) = self.appbars.remove(display_id) else {
                return false;
            };
            self.hwnd_to_display.remove(&(entry.host_hwnd.0 as usize));
            let win_edge = match entry.edge {
                AppBarEdge::Top => ABE_TOP,
                AppBarEdge::Bottom => ABE_BOTTOM,
            };
            unsafe {
                let mut abd = APPBARDATA {
                    cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                    hWnd: entry.host_hwnd,
                    uEdge: win_edge,
                    ..Default::default()
                };
                SHAppBarMessage(ABM_REMOVE, &mut abd);
                let _ = DestroyWindow(entry.host_hwnd);
            }
            true
        }

        fn unregister_all_appbars(&mut self) -> bool {
            let had_any = !self.appbars.is_empty() || !self.external_appbars.is_empty();
            let keys: Vec<String> = self.appbars.keys().cloned().collect();
            for k in keys {
                self.unregister_appbar(&k);
            }
            for (_, ext_raw) in self.external_appbars.drain(..) {
                if ext_raw == 0 {
                    continue;
                }
                unsafe {
                    let mut abd = APPBARDATA {
                        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                        hWnd: HWND(ext_raw as usize as *mut c_void),
                        uEdge: ABE_TOP,
                        ..Default::default()
                    };
                    SHAppBarMessage(ABM_REMOVE, &mut abd);
                }
            }
            had_any
        }

        fn tick_timers(&mut self) {
            if !self.has_shell_lock || self.mode != TaskbarModeArg::Immersive || !self.taskbar_hidden_by_us {
                return;
            }
            let now = unsafe { GetTickCount64() };
            // 4s low-frequency rehide guard in case Explorer popped a taskbar back up or reset alpha
            if now.saturating_sub(self.last_rehide_tick) >= 4000 {
                self.last_rehide_tick = now;
                let trays = enum_explorer_taskbars();
                self.refresh_primary_cache(&trays);
                for t in &trays {
                    let vis = unsafe { IsWindowVisible(t.hwnd).as_bool() };
                    let (layered, click_through, alpha) = read_effective_alpha(t.hwnd);
                    if vis && !(layered && click_through && alpha == Some(0)) {
                        make_window_transparent_passthrough(t.hwnd);
                    }
                }
            }

            // Cheap cursor-first check: zero EnumWindows / OpenProcess when idle outside bottom-right corner.
            let Some(mon_rc) = self.cached_primary_monitor.or_else(|| {
                let hmon = unsafe { MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY) };
                let mut mi = MONITORINFO {
                    cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if unsafe { GetMonitorInfoW(hmon, &mut mi).as_bool() } {
                    self.cached_primary_monitor = Some(mi.rcMonitor);
                    Some(mi.rcMonitor)
                } else {
                    None
                }
            }) else {
                return;
            };

            let mut pt = POINT::default();
            if unsafe { GetCursorPos(&mut pt).is_err() } {
                return;
            }
            let mon_w = mon_rc.right - mon_rc.left;
            let corner_w = (mon_w / 5).clamp(240, 480);
            let in_hot = pt.x >= mon_rc.right - corner_w
                && pt.x <= mon_rc.right
                && pt.y >= mon_rc.bottom - 3
                && pt.y <= mon_rc.bottom;
            if !in_hot {
                self.corner_hover_start_tick = 0;
                self.corner_needs_leave = false;
                return;
            }
            if self.corner_needs_leave || now.saturating_sub(self.last_corner_emit_tick) < 800 {
                return;
            }
            let btn_down = unsafe {
                (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0
                    || (GetAsyncKeyState(VK_RBUTTON.0 as i32) as u16 & 0x8000) != 0
                    || (GetAsyncKeyState(VK_MBUTTON.0 as i32) as u16 & 0x8000) != 0
            };
            if btn_down {
                self.corner_hover_start_tick = 0;
                return;
            }
            let fg = unsafe { GetForegroundWindow() };
            if !fg.0.is_null()
                && Some(fg) != self.cached_primary_tray
                && unsafe { IsWindowVisible(fg).as_bool() && !IsIconic(fg).as_bool() }
            {
                let mut fg_rc = RECT::default();
                if unsafe { GetWindowRect(fg, &mut fg_rc).is_ok() }
                    && fg_rc.left <= mon_rc.left + 4
                    && fg_rc.top <= mon_rc.top + 4
                    && fg_rc.right >= mon_rc.right - 4
                    && fg_rc.bottom >= mon_rc.bottom - 4
                {
                    let style = unsafe { GetWindowLongPtrW(fg, GWL_STYLE) as u32 };
                    if (style & WS_CAPTION.0) != WS_CAPTION.0 && (style & WS_THICKFRAME.0) == 0 {
                        self.corner_hover_start_tick = 0;
                        return;
                    }
                }
            }
            if self.corner_hover_start_tick == 0 {
                self.corner_hover_start_tick = now;
            } else if now.saturating_sub(self.corner_hover_start_tick) >= 120 {
                self.corner_hover_start_tick = 0;
                self.last_corner_emit_tick = now;
                self.corner_needs_leave = true;
                self.callbacks.on_tray_corner_hover();
            }
        }
    }

    pub struct ExplorerQueue {
        shared: Arc<SharedQueueState>,
        thread: Option<JoinHandle<()>>,
    }

    impl ExplorerQueue {
        pub fn start(
            userdata_dir: String,
            has_shell_lock: bool,
            atomics: Arc<ShellTrayAtomics>,
            callbacks: Arc<dyn ExplorerQueueCallbacks>,
        ) -> Result<Self, String> {
            let wake_evt = unsafe { CreateEventW(None, false, false, None) }
                .map_err(|e| format!("CreateEventW explorer-queue: {e}"))?;
            let initial = TaskbarMirrorState {
                mode: "native".into(),
                taskbar_hidden: false,
                auto_hide_active: false,
                auto_hide_changed_by_us: false,
                prev_auto_hide_state: 0,
                visibility: inspect_primary_taskbar_visibility(),
                message: "rust-native · ready".into(),
            };
            let shared = Arc::new(SharedQueueState {
                cmds: Mutex::new(VecDeque::new()),
                wake_evt,
                snapshot: Mutex::new(initial),
            });
            let shared_bg = Arc::clone(&shared);
            let thread = thread::Builder::new()
                .name("explorer-queue".into())
                .spawn(move || {
                    unsafe {
                        let hinst = GetModuleHandleW(None).unwrap_or_default();
                        let wc = WNDCLASSW {
                            lpfnWndProc: Some(appbar_wnd_proc),
                            hInstance: hinst.into(),
                            lpszClassName: APPBAR_WND_CLASS,
                            ..Default::default()
                        };
                        let _ = RegisterClassW(&wc);
                        let taskbar_created_msg = RegisterWindowMessageW(w!("TaskbarCreated"));

                        let mut ctx = ThreadCtx {
                            callbacks,
                            userdata_dir,
                            has_shell_lock,
                            taskbar_created_msg,
                            mode: TaskbarModeArg::Native,
                            flags_read: false,
                            prev_auto_hide_state: 0,
                            auto_hide_changed_by_us: false,
                            taskbar_hidden_by_us: false,
                            modified_windows: Vec::new(),
                            message: "rust-native · ready".into(),
                            appbars: HashMap::new(),
                            hwnd_to_display: HashMap::new(),
                            external_appbars: Vec::new(),
                            last_corner_emit_tick: 0,
                            corner_hover_start_tick: 0,
                            corner_needs_leave: false,
                            last_rehide_tick: GetTickCount64(),
                            cached_primary_tray: None,
                            cached_primary_monitor: None,
                            atomics,
                            shared: Arc::clone(&shared_bg),
                        };

                        // Create a permanent hidden top-level window for TaskbarCreated broadcasts.
                        let listener_hwnd = CreateWindowExW(
                            WS_EX_TOOLWINDOW,
                            APPBAR_WND_CLASS,
                            w!(""),
                            WS_POPUP,
                            0,
                            0,
                            0,
                            0,
                            None,
                            None,
                            Some(hinst.into()),
                            None,
                        )
                        .ok();

                        ACTIVE_THREAD_CTX.with(|c| c.set(&mut ctx as *mut ThreadCtx));

                        let mut running = true;
                        while running {
                            let timeout_ms = if ctx.mode == TaskbarModeArg::Immersive && ctx.taskbar_hidden_by_us {
                                120
                            } else {
                                2000
                            };
                            let handles = [ctx.shared.wake_evt];
                            let _ = MsgWaitForMultipleObjectsEx(
                                Some(&handles),
                                timeout_ms,
                                QS_ALLINPUT,
                                MWMO_INPUTAVAILABLE,
                            );

                            // Red Line 2: Drain both Win32 messages and queued commands on every wakeup.
                            let mut msg = MSG::default();
                            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                                let _ = TranslateMessage(&msg);
                                DispatchMessageW(&msg);
                            }

                            loop {
                                let cmd = ctx.shared.cmds.lock().ok().and_then(|mut q| q.pop_front());
                                let Some(cmd) = cmd else {
                                    break;
                                };
                                match cmd {
                                    QueueCmd::ApplyTaskbarMode { mode, reply } => {
                                        let _ = reply.send(ctx.apply_mode(mode));
                                    }
                                    QueueCmd::RehideIfImmersive { reply } => {
                                        let ok = if ctx.has_shell_lock && ctx.mode == TaskbarModeArg::Immersive && ctx.taskbar_hidden_by_us {
                                            ctx.modified_windows = enum_explorer_taskbars()
                                                .iter()
                                                .map(|t| make_window_transparent_passthrough(t.hwnd))
                                                .collect();
                                            ctx.persist_ledger();
                                            ctx.publish_state();
                                            true
                                        } else {
                                            false
                                        };
                                        let _ = reply.send(ok);
                                    }
                                    QueueCmd::RestoreTaskbar { remove_appbars, reply } => {
                                        let _ = reply.send(ctx.restore(remove_appbars));
                                    }
                                    QueueCmd::GetTaskbarStatus { reply } => {
                                        let _ = reply.send(ctx.build_state());
                                    }
                                    QueueCmd::RegisterAppBar {
                                        display_id,
                                        rect_px,
                                        edge,
                                        reply,
                                    } => {
                                        let _ = reply.send(ctx.register_appbar(display_id, rect_px, edge));
                                    }
                                    QueueCmd::UnregisterAppBar { display_id, reply } => {
                                        let _ = reply.send(ctx.unregister_appbar(&display_id));
                                    }
                                    QueueCmd::UnregisterAllAppBars { reply } => {
                                        let _ = reply.send(ctx.unregister_all_appbars());
                                    }
                                    QueueCmd::TrackExternalAppBar { display_id, hwnd } => {
                                        if !ctx.external_appbars.iter().any(|(_, h)| *h == hwnd) {
                                            ctx.external_appbars.push((display_id, hwnd));
                                        }
                                    }
                                    QueueCmd::UntrackExternalAppBar { hwnd } => {
                                        ctx.external_appbars.retain(|(_, h)| *h != hwnd);
                                    }
                                    QueueCmd::ClearExternalAppBars => {
                                        ctx.external_appbars.clear();
                                    }
                                    QueueCmd::GetAppBars { reply } => {
                                        let mut out: Vec<AppBarMirrorEntry> = ctx
                                            .appbars
                                            .values()
                                            .map(|a| AppBarMirrorEntry {
                                                display_id: a.display_id.clone(),
                                                rect_px: a.rect_px,
                                                managed_hwnd: (a.host_hwnd.0 as usize as u64).to_string(),
                                                external_hwnd: a.external_hwnd.map(|h| h.to_string()),
                                            })
                                            .collect();
                                        for (did, h) in &ctx.external_appbars {
                                            out.push(AppBarMirrorEntry {
                                                display_id: did.clone(),
                                                rect_px: RectPx { left: 0, top: 0, right: 0, bottom: 0 },
                                                managed_hwnd: h.to_string(),
                                                external_hwnd: Some(h.to_string()),
                                            });
                                        }
                                        let _ = reply.send(out);
                                    }
                                    QueueCmd::Stop => {
                                        running = false;
                                        break;
                                    }
                                }
                            }

                            if running {
                                ctx.tick_timers();
                            }
                        }

                        ctx.restore(true);
                        if let Some(h) = listener_hwnd {
                            let _ = DestroyWindow(h);
                        }
                        ACTIVE_THREAD_CTX.with(|c| c.set(std::ptr::null_mut()));
                    }
                })
                .map_err(|e| format!("spawn explorer-queue: {e}"))?;

            Ok(Self {
                shared,
                thread: Some(thread),
            })
        }

        fn send_cmd(&self, cmd: QueueCmd) {
            if let Ok(mut q) = self.shared.cmds.lock() {
                q.push_back(cmd);
            }
            unsafe {
                let _ = SetEvent(self.shared.wake_evt);
            }
        }

        pub fn snapshot(&self) -> TaskbarMirrorState {
            self.shared
                .snapshot
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| TaskbarMirrorState {
                    mode: "native".into(),
                    taskbar_hidden: false,
                    auto_hide_active: false,
                    auto_hide_changed_by_us: false,
                    prev_auto_hide_state: 0,
                    visibility: TaskbarVisibilityDetail::new(false, None, false),
                    message: "unavailable".into(),
                })
        }

        pub fn apply_taskbar_mode_async(
            &self,
            mode: TaskbarModeArg,
        ) -> tokio::sync::oneshot::Receiver<TaskbarMirrorState> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::ApplyTaskbarMode { mode, reply: tx });
            rx
        }

        pub fn rehide_if_immersive_async(&self) -> tokio::sync::oneshot::Receiver<bool> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::RehideIfImmersive { reply: tx });
            rx
        }

        pub fn restore_taskbar_async(
            &self,
            remove_appbars: bool,
        ) -> tokio::sync::oneshot::Receiver<TaskbarMirrorState> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::RestoreTaskbar {
                remove_appbars,
                reply: tx,
            });
            rx
        }

        pub fn get_taskbar_status_async(&self) -> tokio::sync::oneshot::Receiver<TaskbarMirrorState> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::GetTaskbarStatus { reply: tx });
            rx
        }

        pub fn register_appbar_async(
            &self,
            display_id: String,
            rect_px: RectPx,
            edge: AppBarEdge,
        ) -> tokio::sync::oneshot::Receiver<Result<RectPx, String>> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::RegisterAppBar {
                display_id,
                rect_px,
                edge,
                reply: tx,
            });
            rx
        }

        pub fn unregister_appbar_async(
            &self,
            display_id: String,
        ) -> tokio::sync::oneshot::Receiver<bool> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::UnregisterAppBar { display_id, reply: tx });
            rx
        }

        pub fn unregister_all_appbars_async(&self) -> tokio::sync::oneshot::Receiver<bool> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::UnregisterAllAppBars { reply: tx });
            rx
        }

        pub fn track_external_appbar(&self, display_id: String, hwnd: u64) {
            self.send_cmd(QueueCmd::TrackExternalAppBar { display_id, hwnd });
        }

        pub fn untrack_external_appbar(&self, hwnd: u64) {
            self.send_cmd(QueueCmd::UntrackExternalAppBar { hwnd });
        }

        pub fn clear_external_appbars(&self) {
            self.send_cmd(QueueCmd::ClearExternalAppBars);
        }

        pub fn get_appbars_async(&self) -> tokio::sync::oneshot::Receiver<Vec<AppBarMirrorEntry>> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(QueueCmd::GetAppBars { reply: tx });
            rx
        }

        pub fn stop(&mut self) {
            if let Some(handle) = self.thread.take() {
                self.send_cmd(QueueCmd::Stop);
                let _ = handle.join();
            }
        }
    }

    impl Drop for ExplorerQueue {
        fn drop(&mut self) {
            self.stop();
            unsafe {
                let _ = CloseHandle(self.shared.wake_evt);
            }
        }
    }
}

#[cfg(windows)]
pub use imp::{
    enum_explorer_taskbars as _enum_explorer_taskbars, get_primary_explorer_taskbar,
    has_any_cleared_taskbar_prop, inspect_primary_taskbar_visibility, restore_from_ledger_or_props,
    ExplorerQueue,
};

#[cfg(not(windows))]
pub struct ExplorerQueue;

#[cfg(not(windows))]
impl ExplorerQueue {
    pub fn start(
        _userdata_dir: String,
        _has_shell_lock: bool,
        _atomics: Arc<ShellTrayAtomics>,
        _callbacks: Arc<dyn ExplorerQueueCallbacks>,
    ) -> Result<Self, String> {
        Ok(Self)
    }
    pub fn snapshot(&self) -> sa_protocol::messages::TaskbarMirrorState {
        sa_protocol::messages::TaskbarMirrorState {
            mode: "native".into(),
            taskbar_hidden: false,
            auto_hide_active: false,
            auto_hide_changed_by_us: false,
            prev_auto_hide_state: 0,
            visibility: sa_core::TaskbarVisibilityDetail::new(false, None, false),
            message: "unsupported platform".into(),
        }
    }
    pub fn apply_taskbar_mode_async(
        &self,
        _mode: TaskbarModeArg,
    ) -> tokio::sync::oneshot::Receiver<sa_protocol::messages::TaskbarMirrorState> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(self.snapshot());
        rx
    }
    pub fn rehide_if_immersive_async(&self) -> tokio::sync::oneshot::Receiver<bool> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(false);
        rx
    }
    pub fn restore_taskbar_async(
        &self,
        _remove_appbars: bool,
    ) -> tokio::sync::oneshot::Receiver<sa_protocol::messages::TaskbarMirrorState> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(self.snapshot());
        rx
    }
    pub fn get_taskbar_status_async(
        &self,
    ) -> tokio::sync::oneshot::Receiver<sa_protocol::messages::TaskbarMirrorState> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(self.snapshot());
        rx
    }
    pub fn register_appbar_async(
        &self,
        _display_id: String,
        rect_px: sa_core::RectPx,
        edge: AppBarEdge,
    ) -> tokio::sync::oneshot::Receiver<Result<sa_core::RectPx, String>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(Ok(compute_appbar_target_rect(rect_px, edge)));
        rx
    }
    pub fn unregister_appbar_async(&self, _display_id: String) -> tokio::sync::oneshot::Receiver<bool> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(false);
        rx
    }
    pub fn unregister_all_appbars_async(&self) -> tokio::sync::oneshot::Receiver<bool> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(false);
        rx
    }
    pub fn track_external_appbar(&self, _display_id: String, _hwnd: u64) {}
    pub fn untrack_external_appbar(&self, _hwnd: u64) {}
    pub fn clear_external_appbars(&self) {}
    pub fn get_appbars_async(
        &self,
    ) -> tokio::sync::oneshot::Receiver<Vec<sa_protocol::messages::AppBarMirrorEntry>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(Vec::new());
        rx
    }
    pub fn stop(&mut self) {}
}

#[cfg(not(windows))]
pub fn restore_from_ledger_or_props(_userdata_dir: &str) -> Result<bool, String> {
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{compute_appbar_target_rect, AppBarEdge};
    use sa_core::RectPx;

    #[test]
    fn parses_appbar_edge_with_top_default() {
        assert_eq!(AppBarEdge::from_str_lossy(None), AppBarEdge::Top);
        assert_eq!(AppBarEdge::from_str_lossy(Some("top")), AppBarEdge::Top);
        assert_eq!(AppBarEdge::from_str_lossy(Some("BOTTOM")), AppBarEdge::Bottom);
        assert_eq!(AppBarEdge::from_str_lossy(Some(" bottom ")), AppBarEdge::Bottom);
        assert_eq!(AppBarEdge::from_str_lossy(Some("unknown")), AppBarEdge::Top);
    }

    #[test]
    fn computes_top_and_bottom_appbar_rects_with_min_height_clamp() {
        let top = compute_appbar_target_rect(
            RectPx { left: 0, top: 0, right: 1920, bottom: 40 },
            AppBarEdge::Top,
        );
        assert_eq!(top, RectPx { left: 0, top: 0, right: 1920, bottom: 40 });

        let bottom = compute_appbar_target_rect(
            RectPx { left: -1920, top: 1020, right: 0, bottom: 1080 },
            AppBarEdge::Bottom,
        );
        assert_eq!(bottom, RectPx { left: -1920, top: 1020, right: 0, bottom: 1080 });

        let clamped_top = compute_appbar_target_rect(
            RectPx { left: 0, top: 10, right: 800, bottom: 14 },
            AppBarEdge::Top,
        );
        assert_eq!(clamped_top, RectPx { left: 0, top: 10, right: 800, bottom: 26 });

        let clamped_bottom = compute_appbar_target_rect(
            RectPx { left: 0, top: 1075, right: 800, bottom: 1080 },
            AppBarEdge::Bottom,
        );
        assert_eq!(clamped_bottom, RectPx { left: 0, top: 1064, right: 800, bottom: 1080 });
    }
}
