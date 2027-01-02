//! Dedicated `winevent-wm` thread:
//! - Window enumeration (with high Z-band `ApplicationFrameWindow` supplemental scan &
//!   `IPropertyStore` browser multi-profile differentiation)
//! - Monitor enumeration, virtual screen bounds, system work area, fullscreen Z-order coverage
//! - Ordered FIFO batch layout / Z-order writes with cross-DPI `DWMWA_EXTENDED_FRAME_BOUNDS`
//!   subtraction + double `SetWindowPos`
//! - WorkerW desktop layer attach/detach
//! - Zero-idle-polling event-driven mirror snapshot push

use sa_core::{
    is_display_covered_by_fullscreen, merge_high_zband_fullscreen_candidates, FullscreenCandidate,
    RectPx, WS_CAPTION_BIT, WS_EX_APPWINDOW_BIT, WS_EX_LAYERED_BIT, WS_EX_NOACTIVATE_BIT,
    WS_EX_TOOLWINDOW_BIT, WS_EX_TOPMOST_BIT, WS_EX_TRANSPARENT_BIT, WS_THICKFRAME_BIT,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
use tokio::sync::oneshot;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleRectJson {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl SimpleRectJson {
    pub fn from_rect_px(r: RectPx) -> Self {
        Self {
            x: r.left,
            y: r.top,
            w: (r.right - r.left).max(0),
            h: (r.bottom - r.top).max(0),
        }
    }

    pub fn to_rect_px(&self) -> RectPx {
        RectPx {
            left: self.x,
            top: self.y,
            right: self.x + self.w.max(0),
            bottom: self.y + self.h.max(0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Win32MonitorJson {
    pub hmonitor: String,
    pub device_name: String,
    pub is_primary: bool,
    pub bounds_px: SimpleRectJson,
    pub work_area_px: SimpleRectJson,
    pub scale_factor: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayMetaInput {
    pub id: String,
    #[serde(default)]
    pub device_name: Option<String>,
    pub bounds_px: SimpleRectJson,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WmPlacement {
    pub hwnd: String,
    pub rect: SimpleRectJson,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WmConfigUpdate {
    #[serde(default)]
    pub floating_processes: Option<Vec<String>>,
    #[serde(default)]
    pub external_edge_drawer_hwnds: Option<Vec<String>>,
    #[serde(default)]
    pub displays: Option<Vec<DisplayMetaInput>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WmMirrorSnapshot {
    pub windows_snapshot: Vec<Value>,
    pub foreground_hwnd: Option<String>,
    pub topmost_band_snapshot: Vec<Value>,
    pub monitors: Vec<Win32MonitorJson>,
    pub virtual_screen_bounds_px: Option<SimpleRectJson>,
    pub system_work_area_px: Option<SimpleRectJson>,
    pub fullscreen_by_display: Map<String, Value>,
    pub focused_window_frame: Option<Value>,
    pub focused_external_target: Option<Value>,
    pub desktop_attach_status: Option<Value>,
}

pub trait WmQueueCallbacks: Send + Sync + 'static {
    fn on_mirror_snapshot(&self, snap: WmMirrorSnapshot);
}

const SWP_NOSIZE_BIT: u32 = 0x0001;
const SWP_NOMOVE_BIT: u32 = 0x0002;
const SWP_NOZORDER_BIT: u32 = 0x0004;
const SWP_NOACTIVATE_BIT: u32 = 0x0010;
const SWP_FRAMECHANGED_BIT: u32 = 0x0020;
const SWP_NOOWNERZORDER_BIT: u32 = 0x0200;
const SWP_ASYNCWINDOWPOS_BIT: u32 = 0x4000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowPosAction {
    Skip,
    Apply(u32),
}

#[allow(clippy::too_many_arguments)]
fn plan_window_pos_flags(
    was_zoomed: bool,
    dpi_changed: bool,
    pos_changed: bool,
    size_changed: bool,
    want_z_order: bool,
    z_already_ok: bool,
    is_hung: bool,
    force_async: bool,
) -> WindowPosAction {
    let need_z = want_z_order && !z_already_ok;
    let need_size = was_zoomed || dpi_changed || size_changed;
    let need_pos = was_zoomed || dpi_changed || pos_changed;
    if !need_z && !need_size && !need_pos {
        return WindowPosAction::Skip;
    }

    let mut flags = SWP_NOACTIVATE_BIT | SWP_NOOWNERZORDER_BIT;
    if is_hung || force_async {
        flags |= SWP_ASYNCWINDOWPOS_BIT;
    }
    if !need_z {
        flags |= SWP_NOZORDER_BIT;
    }
    if !need_size {
        flags |= SWP_NOSIZE_BIT;
    } else if was_zoomed || dpi_changed {
        flags |= SWP_FRAMECHANGED_BIT;
    }
    if !need_pos {
        flags |= SWP_NOMOVE_BIT;
    }
    WindowPosAction::Apply(flags)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StackAnchorResolution {
    Top,
    After(u64),
    NoZOrderLead,
}

fn resolve_stack_anchor(
    insert_after_opt: Option<u64>,
    anchor_valid_visible_non_topmost: bool,
) -> StackAnchorResolution {
    match insert_after_opt {
        None => StackAnchorResolution::Top,
        Some(raw) if raw != 0 && anchor_valid_visible_non_topmost => {
            StackAnchorResolution::After(raw)
        }
        Some(_) => StackAnchorResolution::NoZOrderLead,
    }
}

fn plan_raise_non_topmost_flags(
    has_rect: bool,
    pos_ok: bool,
    size_ok: bool,
    z_ok: bool,
    is_hung: bool,
) -> WindowPosAction {
    if z_ok && (!has_rect || (pos_ok && size_ok)) {
        return WindowPosAction::Skip;
    }
    let mut bits = SWP_NOACTIVATE_BIT;
    if is_hung {
        bits |= SWP_ASYNCWINDOWPOS_BIT;
    }
    if !has_rect || pos_ok {
        bits |= SWP_NOMOVE_BIT;
    }
    if !has_rect || size_ok {
        bits |= SWP_NOSIZE_BIT;
    }
    if z_ok {
        bits |= SWP_NOZORDER_BIT;
    }
    WindowPosAction::Apply(bits)
}

fn rects_intersect(a: RectPx, b: RectPx) -> bool {
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

fn is_size_satisfied_or_clamped(
    req_w: i32,
    req_h: i32,
    cur_w: i32,
    cur_h: i32,
    clamped: Option<(i32, i32, i32, i32)>,
) -> bool {
    if cur_w == req_w && cur_h == req_h {
        return true;
    }
    clamped
        .map(|(rw, rh, aw, ah)| rw == req_w && rh == req_h && aw == cur_w && ah == cur_h)
        .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExternalFgGeom {
    hwnd: u64,
    is_maximized: bool,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

fn should_refresh_for_fg_geom(
    prev: Option<ExternalFgGeom>,
    cur: Option<ExternalFgGeom>,
) -> bool {
    matches!(cur, Some(c) if Some(c) != prev)
}

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::workerw::WorkerWManager;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::path::Path;
    use std::time::Instant;
    use windows::core::{w, GUID};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, PROPERTYKEY, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, MonitorFromRect, MonitorFromWindow, HDC, HMONITOR,
        MONITORINFOEXW, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PROPVARIANT};
    use windows::Win32::System::Threading::{
        AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::Shell::PropertiesSystem::{
        IPropertyStore, SHGetPropertyStoreForWindow,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, EnumWindows, FindWindowExW, FindWindowW,
        GetAncestor, GetClassNameW, GetForegroundWindow, GetLastActivePopup, GetSystemMetrics,
        GetWindow, GetWindowLongPtrW, GetWindowPlacement, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible, IsZoomed,
        PeekMessageW, PostMessageW, SetForegroundWindow, SetWindowLongPtrW, SetWindowPlacement,
        SetWindowPos, ShowWindow, ShowWindowAsync, SwitchToThisWindow, SystemParametersInfoW,
        ASFW_ANY, GA_ROOTOWNER, GWL_EXSTYLE, GWL_STYLE, GW_HWNDNEXT, GW_HWNDPREV, GW_OWNER,
        HWND_BOTTOM, HWND_TOP, HWND_TOPMOST, MSG, PM_NOREMOVE, SET_WINDOW_POS_FLAGS,
        SPI_GETWORKAREA, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER,
        SWP_NOSIZE, SWP_NOZORDER, SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, SW_SHOWMINNOACTIVE,
        SW_SHOWNOACTIVATE, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WINDOWPLACEMENT, WM_CLOSE, WM_USER,
        WS_MAXIMIZEBOX,
    };

    const IGNORED_CLASSES: &[&str] = &[
        "Progman",
        "WorkerW",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "Windows.UI.Core.CoreWindow",
        "NotifyIconOverflowWindow",
        "ForegroundStaging",
    ];
    const IGNORED_TOPMOST_CLASSES: &[&str] = &[
        "TaskListThumbnailWnd",
        "tooltips_class32",
        "SysShadow",
        "IME",
        "MSCTFIME UI",
        "CEF-OSC-WIDGET",
    ];
    const IGNORED_TITLES: &[&str] = &[
        "Microsoft Text Input Application",
        "Windows Input Experience",
        "Settings",
        "Program Manager",
    ];
    const SKIP_DESKTOP_ANCHOR_CLASSES: &[&str] = &[
        "WorkerW",
        "Progman",
        "Shell_TrayWnd",
        "Shell_SecondaryTrayWnd",
        "IME",
        "MSCTFIME UI",
        "tooltips_class32",
    ];
    const DEFAULT_FLOATING_PROCS: &[&str] = &[
        "taskmgr",
        "snippingtool",
        "calculatorapp",
        "calc",
        "screenclippinghost",
        "magnify",
        "osk",
    ];
    const BROWSER_PROCS: &[&str] = &[
        "chrome",
        "msedge",
        "brave",
        "vivaldi",
        "opera",
        "arc",
        "firefox",
        "waterfox",
        "floorp",
        "zen",
    ];

    const PKEY_AUMID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
        pid: 5,
    };
    const PKEY_RELAUNCH_CMD: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
        pid: 2,
    };
    const PKEY_RELAUNCH_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
        pid: 4,
    };

    fn hwnd_of(raw: u64) -> HWND {
        HWND(raw as usize as *mut c_void)
    }
    fn raw_of(h: HWND) -> u64 {
        h.0 as usize as u64
    }
    fn class_name(h: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(h, &mut buf) };
        if len <= 0 { String::new() } else { String::from_utf16_lossy(&buf[..len as usize]) }
    }
    fn window_title(h: HWND) -> String {
        let mut buf = [0u16; 256];
        let len = unsafe { GetWindowTextW(h, &mut buf) };
        if len <= 0 { String::new() } else { String::from_utf16_lossy(&buf[..len as usize]).trim().to_string() }
    }
    fn window_pid(h: HWND) -> u32 {
        let mut pid = 0u32;
        unsafe { let _ = GetWindowThreadProcessId(h, Some(&mut pid)); }
        pid
    }
    fn is_cloaked(h: HWND) -> bool {
        let mut cloaked = 0u32;
        let ok = unsafe {
            DwmGetWindowAttribute(
                h,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut c_void,
                size_of::<u32>() as u32,
            )
            .is_ok()
        };
        ok && cloaked != 0
    }
    fn extended_frame_rect(h: HWND) -> Option<RECT> {
        let mut rc = RECT::default();
        if unsafe {
            DwmGetWindowAttribute(
                h,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut rc as *mut RECT as *mut c_void,
                size_of::<RECT>() as u32,
            )
            .is_ok()
        } && rc.right > rc.left
            && rc.bottom > rc.top
        {
            Some(rc)
        } else {
            None
        }
    }
    fn root_owner(h: HWND) -> HWND {
        let r = unsafe { GetAncestor(h, GA_ROOTOWNER) };
        if r.0.is_null() { h } else { r }
    }
    fn is_topmost(h: HWND) -> bool {
        (unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u64 & WS_EX_TOPMOST_BIT) != 0
    }
    fn is_z_order_noise_window(h: HWND, anchor: HWND) -> bool {
        if !unsafe { IsWindowVisible(h).as_bool() }
            || unsafe { IsIconic(h).as_bool() }
            || is_topmost(h)
            || is_cloaked(h)
        {
            return true;
        }
        let owner = unsafe { GetWindow(h, GW_OWNER).unwrap_or(HWND(std::ptr::null_mut())) };
        if owner == anchor {
            return true;
        }
        IGNORED_TOPMOST_CLASSES.contains(&class_name(h).as_str())
    }
    fn window_rect_px(h: HWND) -> Option<RectPx> {
        let mut rc = RECT::default();
        if unsafe { GetWindowRect(h, &mut rc) }.is_ok()
            && rc.right > rc.left
            && rc.bottom > rc.top
        {
            Some(RectPx {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            })
        } else {
            None
        }
    }
    fn is_immediately_after_visible_window(
        prev_after: HWND,
        target: HWND,
        check_rect: Option<RectPx>,
    ) -> bool {
        if prev_after.0.is_null() || target.0.is_null() {
            return false;
        }
        let target_rc = check_rect.or_else(|| window_rect_px(target));
        let mut visited = HashSet::from([raw_of(prev_after)]);
        let mut cur =
            unsafe { GetWindow(prev_after, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut())) };
        for _ in 0..48 {
            let raw = raw_of(cur);
            if raw == 0 || !visited.insert(raw) {
                return false;
            }
            if cur == target {
                return true;
            }
            if !is_z_order_noise_window(cur, prev_after) {
                if let (Some(trc), Some(crc)) = (target_rc, window_rect_px(cur)) {
                    if !rects_intersect(trc, crc) {
                        cur = unsafe {
                            GetWindow(cur, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut()))
                        };
                        continue;
                    }
                }
                return false;
            }
            cur = unsafe { GetWindow(cur, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut())) };
        }
        false
    }
    fn is_already_top_non_topmost(target: HWND, check_rect: Option<RectPx>) -> bool {
        if target.0.is_null() || is_topmost(target) {
            return false;
        }
        let mut visited = HashSet::from([raw_of(target)]);
        let mut cur =
            unsafe { GetWindow(target, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
        for _ in 0..48 {
            let raw = raw_of(cur);
            if raw == 0 {
                return true;
            }
            if !visited.insert(raw) {
                return false;
            }
            if !is_z_order_noise_window(cur, target) {
                if let (Some(trc), Some(crc)) = (check_rect, window_rect_px(cur)) {
                    if !rects_intersect(trc, crc) {
                        cur = unsafe {
                            GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut()))
                        };
                        continue;
                    }
                }
                return false;
            }
            cur = unsafe { GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
        }
        false
    }
    fn is_already_top_in_topmost_band(target: HWND) -> bool {
        if target.0.is_null() || !is_topmost(target) {
            return false;
        }
        let mut visited = HashSet::from([raw_of(target)]);
        let mut cur =
            unsafe { GetWindow(target, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
        for _ in 0..48 {
            let raw = raw_of(cur);
            if raw == 0 {
                return true;
            }
            if !visited.insert(raw) {
                return false;
            }
            if !unsafe { IsWindowVisible(cur).as_bool() }
                || unsafe { IsIconic(cur).as_bool() }
                || is_cloaked(cur)
                || !is_topmost(cur)
            {
                cur = unsafe { GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
                continue;
            }
            let owner = unsafe { GetWindow(cur, GW_OWNER).unwrap_or(HWND(std::ptr::null_mut())) };
            if owner == target || IGNORED_TOPMOST_CLASSES.contains(&class_name(cur).as_str()) {
                cur = unsafe { GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
                continue;
            }
            return false;
        }
        false
    }
    struct ManagedPlaceResult {
        ok: bool,
        mutated: bool,
        used_z_order: bool,
    }
    fn monitor_dpi(hmon: HMONITOR) -> u32 {
        let (mut dx, mut dy) = (0u32, 0u32);
        if unsafe { GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) }.is_ok() && dx > 0 {
            dx
        } else {
            96
        }
    }

    fn read_external_fg_geom(electron_pid: u32) -> Option<ExternalFgGeom> {
        let raw_fg = unsafe { GetForegroundWindow() };
        if raw_fg.0.is_null() {
            return None;
        }
        let fg = root_owner(raw_fg);
        if fg.0.is_null() || !unsafe { IsWindowVisible(fg).as_bool() } {
            return None;
        }
        if electron_pid != 0 && window_pid(fg) == electron_pid {
            return None;
        }
        let is_maximized = unsafe { IsZoomed(fg).as_bool() };
        let mut rc = RECT::default();
        if unsafe { GetWindowRect(fg, &mut rc) }.is_err() {
            return None;
        }
        Some(ExternalFgGeom {
            hwnd: raw_of(fg),
            is_maximized,
            left: rc.left,
            top: rc.top,
            right: rc.right,
            bottom: rc.bottom,
        })
    }

    fn read_prop_string(store: &IPropertyStore, key: &PROPERTYKEY) -> Option<String> {
        let mut pv: PROPVARIANT = unsafe { store.GetValue(key).ok()? };
        let text = pv.to_string();
        unsafe { let _ = PropVariantClear(&mut pv); }
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() { None } else { Some(trimmed) }
    }

    fn read_browser_profile(h: HWND, process_name: Option<&str>) -> (Option<String>, Option<String>) {
        let Some(pn) = process_name else { return (None, None) };
        let lower = pn.to_ascii_lowercase();
        if !BROWSER_PROCS.iter().any(|b| lower == *b) {
            return (None, None);
        }
        let Ok(store) = (unsafe { SHGetPropertyStoreForWindow::<IPropertyStore>(h) }) else {
            return (None, None);
        };
        let aumid = read_prop_string(&store, &PKEY_AUMID);
        let profile = read_prop_string(&store, &PKEY_RELAUNCH_NAME)
            .or_else(|| read_prop_string(&store, &PKEY_RELAUNCH_CMD))
            .or_else(|| aumid.clone());
        (aumid, profile)
    }

    pub fn list_win32_monitors() -> Vec<Win32MonitorJson> {
        unsafe extern "system" fn cb(
            hmon: HMONITOR,
            _hdc: HDC,
            _rc: *mut RECT,
            lparam: LPARAM,
        ) -> windows::core::BOOL {
            let out = &mut *(lparam.0 as *mut Vec<Win32MonitorJson>);
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(hmon, &mut info.monitorInfo).as_bool() {
                let rc = info.monitorInfo.rcMonitor;
                let wk = info.monitorInfo.rcWork;
                if rc.right > rc.left && rc.bottom > rc.top {
                    let len = info.szDevice.iter().position(|&u| u == 0).unwrap_or(info.szDevice.len());
                    let device_name = String::from_utf16_lossy(&info.szDevice[..len]);
                    let dpi = monitor_dpi(hmon);
                    out.push(Win32MonitorJson {
                        hmonitor: (hmon.0 as usize as u64).to_string(),
                        device_name,
                        is_primary: (info.monitorInfo.dwFlags & 1) != 0,
                        bounds_px: SimpleRectJson {
                            x: rc.left,
                            y: rc.top,
                            w: rc.right - rc.left,
                            h: rc.bottom - rc.top,
                        },
                        work_area_px: SimpleRectJson {
                            x: wk.left,
                            y: wk.top,
                            w: (wk.right - wk.left).max(0),
                            h: (wk.bottom - wk.top).max(0),
                        },
                        scale_factor: (dpi as f64) / 96.0,
                    });
                }
            }
            true.into()
        }
        let mut out: Vec<Win32MonitorJson> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(None, None, Some(cb), LPARAM(&mut out as *mut Vec<_> as isize));
        }
        out
    }

    pub fn get_virtual_screen_bounds_px() -> Option<SimpleRectJson> {
        let (x, y, w, h) = unsafe {
            (
                GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_XVIRTUALSCREEN),
                GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_YVIRTUALSCREEN),
                GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_CXVIRTUALSCREEN),
                GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_CYVIRTUALSCREEN),
            )
        };
        if w <= 0 || h <= 0 { None } else { Some(SimpleRectJson { x, y, w, h }) }
    }

    pub fn get_system_work_area_px() -> Option<SimpleRectJson> {
        let mut rc = RECT::default();
        if unsafe {
            SystemParametersInfoW(
                SPI_GETWORKAREA,
                0,
                Some(&mut rc as *mut RECT as *mut c_void),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
            .is_ok()
        } && rc.right > rc.left
            && rc.bottom > rc.top
        {
            Some(SimpleRectJson::from_rect_px(RectPx {
                left: rc.left,
                top: rc.top,
                right: rc.right,
                bottom: rc.bottom,
            }))
        } else {
            None
        }
    }

    type DwmPadEntry = (Instant, (i32, i32, i32, i32));

    struct RoleInput<'a> {
        pid: u32,
        process_name: Option<&'a str>,
        cls: &'a str,
        style: u64,
        ex_style: u64,
        has_owner: bool,
        is_min: bool,
        rect: &'a SimpleRectJson,
        mon_bounds: Option<RectPx>,
        hwnd_str: &'a str,
    }

    struct WmState {
        electron_pid: u32,
        floating_processes: HashSet<String>,
        drawer_hwnds: HashSet<String>,
        displays: Vec<DisplayMetaInput>,
        own_desktop_hwnds: HashSet<u64>,
        workerw: WorkerWManager,
        pid_exe_cache: HashMap<u32, (Instant, Option<String>, Option<String>)>,
        dwm_pad_cache: HashMap<u64, DwmPadEntry>,
        min_clamp_cache: HashMap<u64, (i32, i32, i32, i32)>,
        last_req_sizes: HashMap<u64, (i32, i32)>,
        snapshot: WmMirrorSnapshot,
    }

    impl WmState {
        fn new(electron_pid: u32) -> Self {
            let mut floating_processes = HashSet::new();
            for p in DEFAULT_FLOATING_PROCS {
                floating_processes.insert((*p).to_string());
            }
            Self {
                electron_pid,
                floating_processes,
                drawer_hwnds: HashSet::new(),
                displays: Vec::new(),
                own_desktop_hwnds: HashSet::new(),
                workerw: WorkerWManager::default(),
                pid_exe_cache: HashMap::new(),
                dwm_pad_cache: HashMap::new(),
                min_clamp_cache: HashMap::new(),
                last_req_sizes: HashMap::new(),
                snapshot: WmMirrorSnapshot::default(),
            }
        }

        fn displays_changed(&self, next: &[DisplayMetaInput]) -> bool {
            if self.displays.len() != next.len() {
                return true;
            }
            self.displays.iter().zip(next.iter()).any(|(a, b)| {
                a.id != b.id
                    || a.device_name != b.device_name
                    || a.bounds_px.x != b.bounds_px.x
                    || a.bounds_px.y != b.bounds_px.y
                    || a.bounds_px.w != b.bounds_px.w
                    || a.bounds_px.h != b.bounds_px.h
            })
        }

        fn process_exe_info(&mut self, pid: u32) -> (Option<String>, Option<String>) {
            if pid == 0 {
                return (None, None);
            }
            if let Some((ts, exe, pname)) = self.pid_exe_cache.get(&pid) {
                if ts.elapsed() < Duration::from_secs(60) {
                    return (exe.clone(), pname.clone());
                }
            }
            let mut exe_path = None;
            if let Ok(hproc) = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
                let mut buf = [0u16; 520];
                let mut len = buf.len() as u32;
                if unsafe { QueryFullProcessImageNameW(hproc, PROCESS_NAME_WIN32, windows::core::PWSTR(buf.as_mut_ptr()), &mut len) }.is_ok()
                    && len > 0
                {
                    exe_path = Some(String::from_utf16_lossy(&buf[..len as usize]));
                }
                unsafe { let _ = CloseHandle(hproc); }
            }
            let pname = exe_path
                .as_deref()
                .and_then(|p| Path::new(p).file_stem())
                .map(|s| s.to_string_lossy().to_string());
            if self.pid_exe_cache.len() >= 512 {
                self.pid_exe_cache.clear();
            }
            self.pid_exe_cache.insert(pid, (Instant::now(), exe_path.clone(), pname.clone()));
            (exe_path, pname)
        }

        fn match_display_id(&self, h: HWND, is_min: bool, rect: &SimpleRectJson, monitors: &[Win32MonitorJson]) -> (Option<String>, Option<RectPx>) {
            let mut probe_rc = rect.to_rect_px();
            if is_min {
                let mut wp = WINDOWPLACEMENT {
                    length: size_of::<WINDOWPLACEMENT>() as u32,
                    ..Default::default()
                };
                if unsafe { GetWindowPlacement(h, &mut wp) }.is_ok() {
                    let n = wp.rcNormalPosition;
                    if n.right > n.left && n.bottom > n.top {
                        probe_rc = RectPx { left: n.left, top: n.top, right: n.right, bottom: n.bottom };
                    }
                }
            }
            let hmon = unsafe {
                let m = MonitorFromRect(&RECT { left: probe_rc.left, top: probe_rc.top, right: probe_rc.right, bottom: probe_rc.bottom }, MONITOR_DEFAULTTONEAREST);
                if m.0.is_null() { MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) } else { m }
            };
            let mon_str = (hmon.0 as usize as u64).to_string();
            let mon_entry = monitors.iter().find(|m| m.hmonitor == mon_str);
            let mon_bounds = mon_entry.map(|m| m.bounds_px.to_rect_px());
            let dev_name = mon_entry.map(|m| m.device_name.to_ascii_lowercase());

            let display_id = if let Some(ref dn) = dev_name {
                self.displays
                    .iter()
                    .find(|d| d.device_name.as_deref().map(|x| x.to_ascii_lowercase()) == Some(dn.clone()))
                    .map(|d| d.id.clone())
            } else {
                None
            }
            .or_else(|| {
                let mb = mon_bounds?;
                self.displays
                    .iter()
                    .find(|d| {
                        let b = d.bounds_px.to_rect_px();
                        (b.left - mb.left).abs() <= 2
                            && (b.top - mb.top).abs() <= 2
                            && (b.right - mb.right).abs() <= 2
                            && (b.bottom - mb.bottom).abs() <= 2
                    })
                    .map(|d| d.id.clone())
            })
            .or_else(|| {
                let cx = (probe_rc.left + probe_rc.right) / 2;
                let cy = (probe_rc.top + probe_rc.bottom) / 2;
                self.displays
                    .iter()
                    .find(|d| {
                        let b = d.bounds_px.to_rect_px();
                        cx >= b.left && cx < b.right && cy >= b.top && cy < b.bottom
                    })
                    .map(|d| d.id.clone())
            });

            (display_id, mon_bounds)
        }

        fn classify_role(&self, inp: &RoleInput<'_>) -> &'static str {
            if inp.pid == self.electron_pid || IGNORED_CLASSES.contains(&inp.cls) {
                return "ignored";
            }
            let has_caption = (inp.style & WS_CAPTION_BIT) == WS_CAPTION_BIT;
            let has_thick = (inp.style & WS_THICKFRAME_BIT) != 0;
            let has_max = (inp.style & (WS_MAXIMIZEBOX.0 as u64)) != 0;
            let is_app = (inp.ex_style & WS_EX_APPWINDOW_BIT) != 0;
            let is_top = (inp.ex_style & WS_EX_TOPMOST_BIT) != 0;
            if self.drawer_hwnds.contains(inp.hwnd_str) {
                return "floating";
            }
            if !inp.is_min && is_top {
                if let Some(mb) = inp.mon_bounds {
                    let mw = (mb.right - mb.left).max(1);
                    let mh = (mb.bottom - mb.top).max(1);
                    let top_r = inp.rect.y < mb.top - 32 && inp.rect.y + inp.rect.h > mb.top && inp.rect.y + inp.rect.h <= mb.top + mh / 4;
                    let left_r = inp.rect.x < mb.left - 32 && inp.rect.x + inp.rect.w > mb.left && inp.rect.x + inp.rect.w <= mb.left + mw / 4;
                    let right_r = inp.rect.x + inp.rect.w > mb.right + 32 && inp.rect.x < mb.right && inp.rect.x >= mb.right - mw / 4;
                    if top_r || left_r || right_r {
                        return "floating";
                    }
                }
            }
            if !inp.is_min {
                if let Some(mb) = inp.mon_bounds {
                    if inp.rect.w >= (mb.right - mb.left) && inp.rect.h >= (mb.bottom - mb.top) && !has_caption && !has_thick {
                        return "ignored";
                    }
                }
            }
            if inp.cls == "#32770" || (inp.has_owner && !is_app) || !has_thick || !has_max {
                return "floating";
            }
            if let Some(pn) = inp.process_name {
                if self.floating_processes.contains(&pn.to_ascii_lowercase()) {
                    return "floating";
                }
            }
            "managed"
        }

        fn build_snapshot(&mut self) -> WmMirrorSnapshot {
            let monitors = list_win32_monitors();
            let virtual_screen_bounds_px = get_virtual_screen_bounds_px();
            let system_work_area_px = get_system_work_area_px();

            let raw_fg = unsafe { GetForegroundWindow() };
            let fg_root = if !raw_fg.0.is_null() { root_owner(raw_fg) } else { raw_fg };
            let fg_str = if !raw_fg.0.is_null() { Some(raw_of(raw_fg).to_string()) } else { None };
            let fg_root_raw = raw_of(fg_root);

            let mut enum_hwnds: Vec<u64> = Vec::with_capacity(128);
            unsafe extern "system" fn collect_cb(h: HWND, lp: LPARAM) -> windows::core::BOOL {
                let v = &mut *(lp.0 as *mut Vec<u64>);
                v.push(h.0 as usize as u64);
                true.into()
            }
            unsafe {
                let _ = EnumWindows(Some(collect_cb), LPARAM(&mut enum_hwnds as *mut Vec<u64> as isize));
            }

            // High Z-band fullscreen `ApplicationFrameWindow` supplemental scan (kept separate so
            // it is inserted ahead of lower non-topmost maximized windows without perturbing topmost scanning).
            let mut seen_set: HashSet<u64> = enum_hwnds.iter().copied().collect();
            let mut supplemental_afw: Vec<u64> = Vec::new();
            let mut prev_afw: Option<HWND> = None;
            for _ in 0..64 {
                let Ok(found) = (unsafe { FindWindowExW(None, prev_afw, w!("ApplicationFrameWindow"), None) }) else {
                    break;
                };
                let r = raw_of(found);
                if r == 0 {
                    break;
                }
                if seen_set.insert(r) {
                    supplemental_afw.push(r);
                }
                prev_afw = Some(found);
            }

            let mut windows_snapshot = Vec::new();
            let mut fs_candidates: Vec<FullscreenCandidate> = Vec::new();
            let mut supplemental_fs_candidates: Vec<FullscreenCandidate> = Vec::new();
            let mut topmost_externals = Vec::new();
            let mut shell_z = Map::new();
            let mut in_topmost_band = true;
            let mut z_idx = -1i32;

            for (raw_h, is_supplemental) in enum_hwnds
                .into_iter()
                .map(|h| (h, false))
                .chain(supplemental_afw.into_iter().map(|h| (h, true)))
            {
                let h = hwnd_of(raw_h);
                if h.0.is_null() || !unsafe { IsWindowVisible(h) }.as_bool() {
                    continue;
                }
                let style = unsafe { GetWindowLongPtrW(h, GWL_STYLE) } as u64;
                let ex_style = unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u64;
                let pid = window_pid(h);
                let is_min = unsafe { IsIconic(h) }.as_bool();
                let is_max = unsafe { IsZoomed(h) }.as_bool();
                let cloaked = is_cloaked(h);
                let cls = class_name(h);
                let title = window_title(h);
                let owner = unsafe { GetWindow(h, GW_OWNER).unwrap_or(HWND(std::ptr::null_mut())) };
                let has_owner = !owner.0.is_null();
                let mut rc = RECT::default();
                let _ = unsafe { GetWindowRect(h, &mut rc) };
                let rect_px = RectPx { left: rc.left, top: rc.top, right: rc.right, bottom: rc.bottom };
                let ignored_ct = IGNORED_CLASSES.contains(&cls.as_str()) || (!title.is_empty() && IGNORED_TITLES.contains(&title.as_str()));

                // Track fullscreen candidates in Z order (supplemental high Z-band merged before non-topmost).
                let fs_cand = FullscreenCandidate {
                    is_self_process: pid == self.electron_pid,
                    is_visible: true,
                    is_minimized: is_min,
                    is_maximized: is_max,
                    is_cloaked: cloaked,
                    is_ignored_class_or_title: ignored_ct,
                    has_owner,
                    style,
                    ex_style,
                    rect: rect_px,
                };
                if is_supplemental {
                    supplemental_fs_candidates.push(fs_cand);
                } else {
                    fs_candidates.push(fs_cand);
                }

                // Track topmost band until first non-topmost non-cloaked visible window.
                if !is_supplemental && in_topmost_band && !is_min {
                    let is_top = (ex_style & WS_EX_TOPMOST_BIT) != 0;
                    if !is_top {
                        if !cloaked {
                            in_topmost_band = false;
                        }
                    } else {
                        z_idx += 1;
                        let hs = raw_h.to_string();
                        if pid == self.electron_pid {
                            shell_z.insert(hs, json!(z_idx));
                        } else if !cloaked {
                            let is_layered = (ex_style & WS_EX_LAYERED_BIT) != 0;
                            let is_trans = (ex_style & WS_EX_TRANSPARENT_BIT) != 0;
                            if !(is_layered && is_trans)
                                && !IGNORED_CLASSES.contains(&cls.as_str())
                                && !IGNORED_TOPMOST_CLASSES.contains(&cls.as_str())
                                && (title.is_empty() || !IGNORED_TITLES.contains(&title.as_str()))
                            {
                                let fr = extended_frame_rect(h).unwrap_or(rc);
                                let fw = (fr.right - fr.left).max(0);
                                let fh = (fr.bottom - fr.top).max(0);
                                if fw >= 48 && fh >= 24 {
                                    let (_, pname) = self.process_exe_info(pid);
                                    topmost_externals.push(json!({
                                        "hwnd": hs,
                                        "pid": pid,
                                        "processName": pname,
                                        "windowClass": cls,
                                        "title": title,
                                        "boundsPx": { "x": fr.left, "y": fr.top, "w": fw, "h": fh },
                                        "zIndex": z_idx,
                                        "isToolWindow": (ex_style & WS_EX_TOOLWINDOW_BIT) != 0,
                                        "isAppWindow": (ex_style & WS_EX_APPWINDOW_BIT) != 0,
                                        "isLayered": is_layered,
                                        "isNoActivate": (ex_style & WS_EX_NOACTIVATE_BIT) != 0,
                                        "ownerHwnd": raw_of(owner).to_string(),
                                    }));
                                }
                            }
                        }
                    }
                }

                // Alt+Tab window snapshot filtering.
                if windows_snapshot.len() >= 48 || title.is_empty() || ignored_ct || cloaked {
                    continue;
                }
                let is_app = (ex_style & WS_EX_APPWINDOW_BIT) != 0;
                let is_tool = (ex_style & WS_EX_TOOLWINDOW_BIT) != 0;
                let is_noact = (ex_style & WS_EX_NOACTIVATE_BIT) != 0;
                if (is_tool || is_noact) && !is_app {
                    continue;
                }
                if has_owner && !is_app {
                    continue;
                }
                if pid == self.electron_pid {
                    continue;
                }
                let bounds = SimpleRectJson::from_rect_px(rect_px);
                if !is_min && (bounds.w < 80 || bounds.h < 60) {
                    continue;
                }
                let (exe_path, process_name) = self.process_exe_info(pid);
                let (display_id, mon_bounds) = self.match_display_id(h, is_min, &bounds, &monitors);
                let hwnd_str = raw_h.to_string();
                let role = self.classify_role(&RoleInput {
                    pid,
                    process_name: process_name.as_deref(),
                    cls: &cls,
                    style,
                    ex_style,
                    has_owner,
                    is_min,
                    rect: &bounds,
                    mon_bounds,
                    hwnd_str: &hwnd_str,
                });
                let (aumid, profile_id) = read_browser_profile(h, process_name.as_deref());
                let mut obj = json!({
                    "hwnd": hwnd_str,
                    "title": title,
                    "bounds": bounds,
                    "pid": pid,
                    "processName": process_name,
                    "exePath": exe_path,
                    "windowClass": cls,
                    "windowRole": role,
                    "isMinimized": is_min,
                    "isMaximized": is_max,
                    "isForeground": fg_root_raw != 0 && raw_h == fg_root_raw,
                    "isSuperagent": title == "superagent Desktop",
                });
                if let Some(d) = display_id {
                    obj["displayId"] = json!(d);
                }
                if let Some(id) = aumid {
                    obj["appUserModelId"] = json!(id);
                }
                if let Some(pf) = profile_id {
                    obj["profileId"] = json!(pf);
                }
                windows_snapshot.push(obj);
            }

            // Fullscreen coverage per monitor & configured display ID.
            let merged_fs = merge_high_zband_fullscreen_candidates(
                &fs_candidates,
                &supplemental_fs_candidates,
            );
            let mut fullscreen_by_display = Map::new();
            for m in &monitors {
                let covered = is_display_covered_by_fullscreen(&merged_fs, m.bounds_px.to_rect_px(), 4);
                fullscreen_by_display.insert(m.device_name.clone(), json!(covered));
                if let Some(d) = self.displays.iter().find(|d| {
                    d.device_name.as_deref().map(|x| x.eq_ignore_ascii_case(&m.device_name)).unwrap_or(false)
                }) {
                    fullscreen_by_display.insert(d.id.clone(), json!(covered));
                }
            }
            for d in &self.displays {
                let covered = is_display_covered_by_fullscreen(&merged_fs, d.bounds_px.to_rect_px(), 4);
                fullscreen_by_display.insert(d.id.clone(), json!(covered));
            }

            let focused_window_frame = self.compute_focused_frame(raw_fg, &monitors);
            let focused_external_target = self.compute_focused_external_target(raw_fg, &monitors);

            let mut topmost_band_snapshot = Vec::new();
            topmost_band_snapshot.push(json!({
                "externalWindows": topmost_externals,
                "shellZByHwnd": shell_z,
            }));

            let snap = WmMirrorSnapshot {
                windows_snapshot,
                foreground_hwnd: fg_str,
                topmost_band_snapshot,
                monitors,
                virtual_screen_bounds_px,
                system_work_area_px,
                fullscreen_by_display,
                focused_window_frame,
                focused_external_target,
                desktop_attach_status: serde_json::to_value(self.workerw.status()).ok(),
            };
            self.snapshot = snap.clone();
            snap
        }

        fn compute_focused_frame(&mut self, raw_fg: HWND, monitors: &[Win32MonitorJson]) -> Option<Value> {
            if raw_fg.0.is_null() {
                return None;
            }
            let h = root_owner(raw_fg);
            if h.0.is_null() || !unsafe { IsWindow(Some(h)).as_bool() } || !unsafe { IsWindowVisible(h).as_bool() } || unsafe { IsIconic(h).as_bool() } {
                return None;
            }
            let pid = window_pid(h);
            if pid == self.electron_pid {
                return None;
            }
            let cls = class_name(h);
            if IGNORED_CLASSES.contains(&cls.as_str()) {
                return None;
            }
            let title = window_title(h);
            if !title.is_empty() && IGNORED_TITLES.contains(&title.as_str()) {
                return None;
            }
            let rc = extended_frame_rect(h).or_else(|| {
                let mut r = RECT::default();
                unsafe { GetWindowRect(h, &mut r).ok()?; }
                Some(r)
            })?;
            let rect_px = SimpleRectJson::from_rect_px(RectPx { left: rc.left, top: rc.top, right: rc.right, bottom: rc.bottom });
            if rect_px.w < 80 || rect_px.h < 60 {
                return None;
            }
            let style = unsafe { GetWindowLongPtrW(h, GWL_STYLE) } as u64;
            let ex_style = unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u64;
            let has_owner = !unsafe { GetWindow(h, GW_OWNER).unwrap_or(HWND(std::ptr::null_mut())) }.0.is_null();
            let (display_id, mon_bounds) = self.match_display_id(h, false, &rect_px, monitors);
            let hs = raw_of(h).to_string();
            if self.classify_role(&RoleInput {
                pid,
                process_name: None,
                cls: &cls,
                style,
                ex_style,
                has_owner,
                is_min: false,
                rect: &rect_px,
                mon_bounds,
                hwnd_str: &hs,
            }) == "ignored" {
                return None;
            }
            let mut out = json!({
                "hwnd": hs,
                "rectPx": rect_px,
                "isMaximized": unsafe { IsZoomed(h).as_bool() },
                "title": title,
            });
            if let Some(d) = display_id {
                out["displayId"] = json!(d);
            }
            Some(out)
        }

        fn compute_focused_external_target(&mut self, raw_fg: HWND, monitors: &[Win32MonitorJson]) -> Option<Value> {
            if raw_fg.0.is_null() || !unsafe { IsWindowVisible(raw_fg).as_bool() } || unsafe { IsIconic(raw_fg).as_bool() } {
                return None;
            }
            if window_pid(raw_fg) == self.electron_pid || is_cloaked(raw_fg) {
                return None;
            }
            let cls = class_name(raw_fg);
            if IGNORED_CLASSES.contains(&cls.as_str()) || cls == "IME" || cls == "MSCTFIME UI" || cls == "#32768" {
                return None;
            }
            let title = window_title(raw_fg);
            if !title.is_empty() && IGNORED_TITLES.contains(&title.as_str()) {
                return None;
            }
            let root = root_owner(raw_fg);
            let rc = extended_frame_rect(raw_fg)
                .or_else(|| {
                    let mut r = RECT::default();
                    unsafe { GetWindowRect(raw_fg, &mut r).ok()?; }
                    Some(r)
                })
                .unwrap_or_default();
            let rect_px = SimpleRectJson::from_rect_px(RectPx { left: rc.left, top: rc.top, right: rc.right, bottom: rc.bottom });
            let (display_id, _) = self.match_display_id(raw_fg, false, &rect_px, monitors);
            let mut out = json!({ "hwnd": raw_of(raw_fg).to_string() });
            if raw_of(root) != 0 && root != raw_fg {
                out["rootOwnerHwnd"] = json!(raw_of(root).to_string());
            }
            if let Some(d) = display_id {
                out["displayId"] = json!(d);
            }
            Some(out)
        }

        fn compensated_rect(&mut self, h: HWND, target: &SimpleRectJson) -> SimpleRectJson {
            let key = raw_of(h);
            let (l, t, r, b) = if let Some((ts, pads)) = self.dwm_pad_cache.get(&key) {
                if ts.elapsed() <= Duration::from_millis(300) {
                    *pads
                } else {
                    self.measure_dwm_pad(h)
                }
            } else {
                self.measure_dwm_pad(h)
            };
            SimpleRectJson {
                x: target.x - l,
                y: target.y - t,
                w: (target.w + l + r).max(1),
                h: (target.h + t + b).max(1),
            }
        }

        fn measure_dwm_pad(&mut self, h: HWND) -> (i32, i32, i32, i32) {
            let mut wr = RECT::default();
            if unsafe { GetWindowRect(h, &mut wr) }.is_err() || wr.left <= -16000 || wr.top <= -16000 {
                return (0, 0, 0, 0);
            }
            let Some(fr) = extended_frame_rect(h) else { return (0, 0, 0, 0) };
            let (rl, rt, rr, rb) = (fr.left - wr.left, fr.top - wr.top, wr.right - fr.right, wr.bottom - fr.bottom);
            if rl.abs() > 32 || rt.abs() > 32 || rr.abs() > 32 || rb.abs() > 32 {
                return (0, 0, 0, 0);
            }
            let pads = (rl.clamp(0, 24), rt.clamp(0, 24), rr.clamp(0, 24), rb.clamp(0, 24));
            self.dwm_pad_cache.insert(raw_of(h), (Instant::now(), pads));
            pads
        }

        fn place_managed_window(
            &mut self,
            h: HWND,
            target: &SimpleRectJson,
            insert_after: Option<HWND>,
            is_hung: bool,
            force_async: bool,
        ) -> ManagedPlaceResult {
            let raw = raw_of(h);
            let src_mon = unsafe { MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST) };
            let dst_rc = RECT {
                left: target.x,
                top: target.y,
                right: target.x + target.w.max(1),
                bottom: target.y + target.h.max(1),
            };
            let dst_mon = unsafe { MonitorFromRect(&dst_rc, MONITOR_DEFAULTTONEAREST) };
            let src_dpi = monitor_dpi(src_mon);
            let dst_dpi = monitor_dpi(dst_mon);
            let dpi_changed = src_mon != dst_mon && src_dpi != dst_dpi;
            let was_zoomed = unsafe { IsZoomed(h).as_bool() };
            if was_zoomed {
                let mut wp = WINDOWPLACEMENT {
                    length: size_of::<WINDOWPLACEMENT>() as u32,
                    ..Default::default()
                };
                if unsafe { GetWindowPlacement(h, &mut wp) }.is_ok() {
                    wp.showCmd = SW_SHOWNOACTIVATE.0 as u32;
                    let _ = unsafe { SetWindowPlacement(h, &wp) };
                } else {
                    let _ = unsafe { ShowWindowAsync(h, SW_RESTORE) };
                }
                self.dwm_pad_cache.remove(&raw);
                self.min_clamp_cache.remove(&raw);
                self.last_req_sizes.remove(&raw);
            }

            let rect = if dpi_changed {
                self.dwm_pad_cache.remove(&raw);
                let (l, t, r, b) = self.measure_dwm_pad(h);
                let ratio = (dst_dpi as f64) / (src_dpi.max(1) as f64);
                let sl = ((l as f64) * ratio).round().clamp(0.0, 24.0) as i32;
                let st = ((t as f64) * ratio).round().clamp(0.0, 24.0) as i32;
                let sr = ((r as f64) * ratio).round().clamp(0.0, 24.0) as i32;
                let sb = ((b as f64) * ratio).round().clamp(0.0, 24.0) as i32;
                self.dwm_pad_cache.remove(&raw);
                SimpleRectJson {
                    x: target.x - sl,
                    y: target.y - st,
                    w: (target.w + sl + sr).max(1),
                    h: (target.h + st + sb).max(1),
                }
            } else {
                self.compensated_rect(h, target)
            };

            let mut wr = RECT::default();
            let has_wr = unsafe { GetWindowRect(h, &mut wr).is_ok() };
            let (cw, ch) = (wr.right - wr.left, wr.bottom - wr.top);
            if !was_zoomed && !dpi_changed && has_wr {
                if let Some((rw, rh)) = self.last_req_sizes.get(&raw).copied() {
                    if cw != rw || ch != rh {
                        self.min_clamp_cache.insert(raw, (rw, rh, cw, ch));
                    } else {
                        self.min_clamp_cache.remove(&raw);
                    }
                }
            }
            let clamped_unchanged = !was_zoomed
                && !dpi_changed
                && has_wr
                && self
                    .min_clamp_cache
                    .get(&raw)
                    .copied()
                    .map(|(rw, rh, aw, ah)| rw == rect.w && rh == rect.h && aw == cw && ah == ch)
                    .unwrap_or(false);
            let size_changed =
                !clamped_unchanged && (was_zoomed || dpi_changed || !has_wr || cw != rect.w || ch != rect.h);
            let pos_changed = was_zoomed || dpi_changed || !has_wr || wr.left != rect.x || wr.top != rect.y;

            let want_z_order = insert_after.is_some();
            let z_check_rect = if pos_changed || size_changed {
                Some(rect.to_rect_px())
            } else {
                window_rect_px(h)
            };
            let z_already_ok = if !want_z_order || is_hung {
                false
            } else if let Some(anchor) = insert_after {
                if anchor == HWND_TOP {
                    is_already_top_non_topmost(h, z_check_rect)
                } else {
                    is_immediately_after_visible_window(anchor, h, z_check_rect)
                }
            } else {
                false
            };

            let flags_u32 = match plan_window_pos_flags(
                was_zoomed,
                dpi_changed,
                pos_changed,
                size_changed,
                want_z_order,
                z_already_ok,
                is_hung,
                force_async,
            ) {
                WindowPosAction::Skip => {
                    return ManagedPlaceResult {
                        ok: true,
                        mutated: false,
                        used_z_order: want_z_order,
                    };
                }
                WindowPosAction::Apply(bits) => bits,
            };

            let flags = SET_WINDOW_POS_FLAGS(flags_u32);
            let mut used_z_order = want_z_order;
            let pass_after = if (flags.0 & SWP_NOZORDER.0) != 0 {
                None
            } else {
                insert_after
            };
            let mut ok = unsafe {
                SetWindowPos(h, pass_after, rect.x, rect.y, rect.w, rect.h, flags).is_ok()
            };
            if !ok && pass_after.is_some() {
                // Never fall back to HWND_TOP when an explicit anchor failed, or the window could jump over agentHomeWindow.
                ok = unsafe {
                    SetWindowPos(
                        h,
                        None,
                        rect.x,
                        rect.y,
                        rect.w,
                        rect.h,
                        flags | SWP_NOZORDER,
                    )
                    .is_ok()
                };
                if ok {
                    used_z_order = false;
                }
            }

            if ok {
                if size_changed && !was_zoomed && !dpi_changed {
                    self.last_req_sizes.insert(raw, (rect.w, rect.h));
                }
                if dpi_changed {
                    // Re-measure extended frame bounds on the destination monitor before the second pass.
                    self.dwm_pad_cache.remove(&raw);
                    let rect2 = self.compensated_rect(h, target);
                    let _ = unsafe {
                        SetWindowPos(
                            h,
                            None,
                            rect2.x,
                            rect2.y,
                            rect2.w,
                            rect2.h,
                            SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
                        )
                    };
                }
            }
            ManagedPlaceResult {
                ok,
                mutated: ok,
                used_z_order,
            }
        }

        fn find_floor(&self, self_h: u64) -> HWND {
            let Ok(progman) = (unsafe { FindWindowW(w!("Progman"), None) }) else {
                return HWND(std::ptr::null_mut());
            };
            if progman.0.is_null() {
                return HWND(std::ptr::null_mut());
            }
            let has_dv = |h: HWND| {
                unsafe { FindWindowExW(Some(h), None, w!("SHELLDLL_DefView"), None) }
                    .map(|v| !v.0.is_null())
                    .unwrap_or(false)
            };
            let (mut floor, found_dv) = (progman, has_dv(progman));
            let mut visited = HashSet::from([raw_of(progman)]);
            let mut cur = unsafe { GetWindow(progman, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
            for _ in 0..32 {
                let raw = raw_of(cur);
                if raw == 0 || !visited.insert(raw) {
                    break;
                }
                if raw != self_h && !self.own_desktop_hwnds.contains(&raw) {
                    let cls = class_name(cur);
                    if cls == "WorkerW" || cls == "Progman" {
                        let dv = has_dv(cur);
                        if dv || unsafe { IsWindowVisible(cur).as_bool() } {
                            floor = cur;
                            if dv {
                                break;
                            }
                        }
                        cur = unsafe { GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
                        continue;
                    }
                    if found_dv || unsafe { IsWindowVisible(cur).as_bool() } {
                        break;
                    }
                }
                cur = unsafe { GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
            }
            floor
        }

        fn is_safe_bottom(&self, my_h: u64, floor: HWND) -> bool {
            let floor_raw = raw_of(floor);
            if my_h == 0 || floor_raw == 0 {
                return false;
            }
            let mut visited = HashSet::from([my_h]);
            let mut cur = unsafe { GetWindow(hwnd_of(my_h), GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut())) };
            for _ in 0..64 {
                let raw = raw_of(cur);
                if raw == 0 || !visited.insert(raw) {
                    break;
                }
                if raw == floor_raw {
                    return true;
                }
                if !self.own_desktop_hwnds.contains(&raw)
                    && unsafe { IsWindowVisible(cur).as_bool() }
                    && !unsafe { IsIconic(cur).as_bool() }
                {
                    return false;
                }
                cur = unsafe { GetWindow(cur, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut())) };
            }
            false
        }

        fn resolve_safe_after(&self, my_h: u64, floor: HWND) -> HWND {
            if floor.0.is_null() {
                return HWND_BOTTOM;
            }
            let mut visited = HashSet::from([raw_of(floor)]);
            let mut cur = unsafe { GetWindow(floor, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
            for _ in 0..128 {
                let raw = raw_of(cur);
                if raw == 0 || !visited.insert(raw) {
                    break;
                }
                if raw != my_h {
                    if is_topmost(cur) {
                        return HWND_TOP;
                    }
                    if !SKIP_DESKTOP_ANCHOR_CLASSES.contains(&class_name(cur).as_str()) {
                        return cur;
                    }
                }
                cur = unsafe { GetWindow(cur, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut())) };
            }
            HWND_TOP
        }

        fn focus_hwnd(&self, h: HWND) -> bool {
            if h.0.is_null() || !unsafe { IsWindow(Some(h)).as_bool() } {
                return false;
            }
            let target_hung = unsafe { IsHungAppWindow(h).as_bool() };
            if unsafe { IsIconic(h).as_bool() } {
                unsafe {
                    if target_hung {
                        let _ = ShowWindowAsync(h, SW_RESTORE);
                    } else {
                        let _ = ShowWindow(h, SW_RESTORE);
                    }
                }
            }
            let mut target = h;
            if !target_hung {
                let popup = unsafe { GetLastActivePopup(h) };
                if !popup.0.is_null() && unsafe { IsWindowVisible(popup).as_bool() } {
                    target = popup;
                }
            }
            let cur_tid = unsafe { GetCurrentThreadId() };
            let fg = unsafe { GetForegroundWindow() };
            let fg_hung = !fg.0.is_null() && unsafe { IsHungAppWindow(fg).as_bool() };
            let fg_tid = if !target_hung && !fg_hung && !fg.0.is_null() {
                let mut pid = 0u32;
                unsafe { GetWindowThreadProcessId(fg, Some(&mut pid)) }
            } else {
                0
            };
            let target_tid = if !target_hung {
                let mut pid = 0u32;
                unsafe { GetWindowThreadProcessId(target, Some(&mut pid)) }
            } else {
                0
            };
            let attached_fg = fg_tid != 0
                && fg_tid != cur_tid
                && unsafe { AttachThreadInput(cur_tid, fg_tid, true).as_bool() };
            let attached_target = target_tid != 0
                && target_tid != cur_tid
                && target_tid != fg_tid
                && unsafe { AttachThreadInput(cur_tid, target_tid, true).as_bool() };
            let z_flags = SWP_NOMOVE
                | SWP_NOSIZE
                | if target_hung {
                    SWP_ASYNCWINDOWPOS
                } else {
                    SET_WINDOW_POS_FLAGS(0)
                };
            let mut ok = unsafe {
                let _ = AllowSetForegroundWindow(ASFW_ANY);
                let _ = BringWindowToTop(target);
                let _ = SetWindowPos(target, Some(HWND_TOP), 0, 0, 0, 0, z_flags);
                SetForegroundWindow(target).as_bool()
            };
            if !target_hung && unsafe { GetForegroundWindow() } != target {
                unsafe {
                    SwitchToThisWindow(target, true);
                }
                let now_fg = unsafe { GetForegroundWindow() };
                ok = ok || now_fg == target || now_fg == h;
            }
            if !target_hung && !is_topmost(target) && unsafe { GetForegroundWindow() } != target {
                unsafe {
                    let _ = SetWindowPos(
                        target,
                        Some(HWND_TOP),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                }
            }
            if attached_target {
                unsafe {
                    let _ = AttachThreadInput(cur_tid, target_tid, false);
                }
            }
            if attached_fg {
                unsafe {
                    let _ = AttachThreadInput(cur_tid, fg_tid, false);
                }
            }
            ok
        }

        fn resolve_rule_target(&mut self, hwnd_raw: u64) -> Option<Value> {
            let h = hwnd_of(hwnd_raw);
            if h.0.is_null() || !unsafe { IsWindow(Some(h)).as_bool() } {
                return None;
            }
            let pid = window_pid(h);
            if pid == self.electron_pid {
                return None;
            }
            let root = root_owner(h);
            let cls = class_name(h);
            let title = window_title(h);
            let (_, pname) = self.process_exe_info(pid);
            let mut out = json!({ "hwnd": hwnd_raw.to_string(), "pid": pid });
            if raw_of(root) != 0 {
                out["rootOwnerHwnd"] = json!(raw_of(root).to_string());
            }
            if let Some(p) = pname {
                out["processName"] = json!(p);
            }
            if !cls.is_empty() {
                out["windowClass"] = json!(cls);
            }
            if !title.is_empty() {
                out["title"] = json!(title);
            }
            Some(out)
        }
    }

    enum WmCmd {
        SetConfig(WmConfigUpdate),
        RefreshMirror(Option<oneshot::Sender<WmMirrorSnapshot>>),
        ApplyRects(Vec<WmPlacement>),
        ApplyStack(Vec<WmPlacement>, Option<u64>),
        PlaceAfter(u64, u64),
        NudgeBelow(i32, Option<String>),
        SetNoActivate(u64, bool),
        PinToBottom(u64, Option<SimpleRectJson>),
        RaiseTopmost(u64, Option<SimpleRectJson>),
        RaiseNonTopmost(u64, Option<SimpleRectJson>),
        EnforceBoundsTopmost(u64, SimpleRectJson, bool),
        Focus(u64),
        Close(u64),
        Minimize(u64),
        Maximize(u64),
        Restore(u64),
        Move(u64, SimpleRectJson),
        ParkOffscreen(u64, i32, i32),
        ShowDesktopBatch(Vec<u64>, Vec<u64>, Option<u64>),
        ResolveRuleTarget(u64, oneshot::Sender<Option<Value>>),
        AttachDesktop(u64, Option<SimpleRectJson>, oneshot::Sender<Value>),
        DetachDesktop(u64, oneshot::Sender<Value>),
        DesktopStatus(oneshot::Sender<Value>),
        Stop,
    }

    pub struct WmQueue {
        tx: mpsc::Sender<WmCmd>,
        snapshot: Arc<Mutex<WmMirrorSnapshot>>,
        handle: Option<JoinHandle<()>>,
    }

    impl WmQueue {
        pub fn start(electron_pid: u32, callbacks: Arc<dyn WmQueueCallbacks>) -> Result<Self, String> {
            let (tx, rx) = mpsc::channel::<WmCmd>();
            let snapshot = Arc::new(Mutex::new(WmMirrorSnapshot::default()));
            let snap_ref = Arc::clone(&snapshot);
            let handle = thread::Builder::new()
                .name("winevent-wm".into())
                .spawn(move || {
                    unsafe {
                        let mut msg = MSG::default();
                        let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
                    }
                    let mut st = WmState::new(electron_pid);
                    let initial = st.build_snapshot();
                    if let Ok(mut g) = snap_ref.lock() {
                        *g = initial.clone();
                    }
                    callbacks.on_mirror_snapshot(initial);

                    let mut last_fg_geom = read_external_fg_geom(electron_pid);
                    let mut dirty = false;
                    loop {
                        let cmd = if dirty {
                            match rx.recv_timeout(Duration::from_millis(40)) {
                                Ok(c) => c,
                                Err(mpsc::RecvTimeoutError::Timeout) => {
                                    dirty = false;
                                    let snap = st.build_snapshot();
                                    last_fg_geom = read_external_fg_geom(electron_pid);
                                    if let Ok(mut g) = snap_ref.lock() {
                                        *g = snap.clone();
                                    }
                                    callbacks.on_mirror_snapshot(snap);
                                    continue;
                                }
                                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        } else {
                            match rx.recv_timeout(Duration::from_millis(200)) {
                                Ok(c) => c,
                                Err(mpsc::RecvTimeoutError::Timeout) => {
                                    let cur_fg_geom = read_external_fg_geom(electron_pid);
                                    if should_refresh_for_fg_geom(last_fg_geom, cur_fg_geom) {
                                        last_fg_geom = cur_fg_geom;
                                        let snap = st.build_snapshot();
                                        if let Ok(mut g) = snap_ref.lock() {
                                            *g = snap.clone();
                                        }
                                        callbacks.on_mirror_snapshot(snap);
                                    }
                                    continue;
                                }
                                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            }
                        };

                        match cmd {
                            WmCmd::SetConfig(cfg) => {
                                if let Some(fp) = cfg.floating_processes {
                                    st.floating_processes.clear();
                                    for d in DEFAULT_FLOATING_PROCS {
                                        st.floating_processes.insert((*d).to_string());
                                    }
                                    for n in fp {
                                        let t = n.trim().to_ascii_lowercase();
                                        if !t.is_empty() {
                                            st.floating_processes.insert(t);
                                        }
                                    }
                                }
                                if let Some(dh) = cfg.external_edge_drawer_hwnds {
                                    st.drawer_hwnds = dh.into_iter().filter(|s| !s.is_empty() && s != "0").collect();
                                }
                                if let Some(ds) = cfg.displays {
                                    if st.displays_changed(&ds) {
                                        st.dwm_pad_cache.clear();
                                        st.min_clamp_cache.clear();
                                        st.last_req_sizes.clear();
                                    }
                                    st.displays = ds;
                                }
                                dirty = true;
                            }
                            WmCmd::RefreshMirror(reply) => {
                                if let Some(tx_r) = reply {
                                    dirty = false;
                                    let snap = st.build_snapshot();
                                    last_fg_geom = read_external_fg_geom(electron_pid);
                                    if let Ok(mut g) = snap_ref.lock() {
                                        *g = snap.clone();
                                    }
                                    callbacks.on_mirror_snapshot(snap.clone());
                                    let _ = tx_r.send(snap);
                                } else {
                                    dirty = true;
                                }
                            }
                            WmCmd::ApplyRects(list) => {
                                let mut any_mutated = false;
                                for p in list {
                                    let Ok(raw) = p.hwnd.parse::<u64>() else { continue };
                                    let h = hwnd_of(raw);
                                    if h.0.is_null()
                                        || !unsafe { IsWindow(Some(h)).as_bool() }
                                        || !unsafe { IsWindowVisible(h).as_bool() }
                                        || unsafe { IsIconic(h).as_bool() }
                                    {
                                        continue;
                                    }
                                    let is_hung = unsafe { IsHungAppWindow(h).as_bool() };
                                    let res = st.place_managed_window(h, &p.rect, None, is_hung, true);
                                    if res.mutated {
                                        any_mutated = true;
                                    }
                                }
                                if any_mutated {
                                    dirty = true;
                                }
                            }
                            WmCmd::ApplyStack(list, insert_after_opt) => {
                                let anchor_valid = insert_after_opt
                                    .map(|raw_a| {
                                        let cand = hwnd_of(raw_a);
                                        !cand.0.is_null()
                                            && unsafe { IsWindow(Some(cand)).as_bool() }
                                            && unsafe { IsWindowVisible(cand).as_bool() }
                                            && !is_topmost(cand)
                                    })
                                    .unwrap_or(false);
                                let mut prev_after: Option<HWND> =
                                    match resolve_stack_anchor(insert_after_opt, anchor_valid) {
                                        StackAnchorResolution::Top => Some(HWND_TOP),
                                        StackAnchorResolution::After(raw_a) => Some(hwnd_of(raw_a)),
                                        StackAnchorResolution::NoZOrderLead => None,
                                    };
                                let mut any_mutated = false;
                                for p in list {
                                    let Ok(raw) = p.hwnd.parse::<u64>() else { continue };
                                    let h = hwnd_of(raw);
                                    if h.0.is_null()
                                        || !unsafe { IsWindow(Some(h)).as_bool() }
                                        || !unsafe { IsWindowVisible(h).as_bool() }
                                        || unsafe { IsIconic(h).as_bool() }
                                    {
                                        continue;
                                    }
                                    let is_hung = unsafe { IsHungAppWindow(h).as_bool() };
                                    let res = st.place_managed_window(
                                        h,
                                        &p.rect,
                                        prev_after,
                                        is_hung,
                                        false,
                                    );
                                    if res.mutated {
                                        any_mutated = true;
                                    }
                                    if res.ok && res.used_z_order && !is_hung && !is_topmost(h) {
                                        prev_after = Some(h);
                                    }
                                }
                                if any_mutated {
                                    dirty = true;
                                }
                            }
                            WmCmd::PlaceAfter(raw_h, raw_a) => {
                                let (h, a) = (hwnd_of(raw_h), hwnd_of(raw_a));
                                if !h.0.is_null() && !a.0.is_null() && h != a && unsafe { IsWindow(Some(h)).as_bool() } && unsafe { IsWindow(Some(a)).as_bool() } {
                                    unsafe {
                                        let _ = SetWindowPos(h, Some(a), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS);
                                    }
                                }
                            }
                            WmCmd::NudgeBelow(top_px, display_id) => {
                                let wins = st.snapshot.windows_snapshot.clone();
                                for w in wins {
                                    if w.get("windowRole").and_then(|v| v.as_str()) != Some("managed")
                                        || w.get("isMinimized").and_then(|v| v.as_bool()).unwrap_or(false)
                                        || w.get("isMaximized").and_then(|v| v.as_bool()).unwrap_or(false)
                                    {
                                        continue;
                                    }
                                    if let Some(ref did) = display_id {
                                        if w.get("displayId").and_then(|v| v.as_str()) != Some(did.as_str()) {
                                            continue;
                                        }
                                    }
                                    if let Some(raw) = w.get("hwnd").and_then(|v| v.as_str()).and_then(|s| s.parse::<u64>().ok()) {
                                        let h = hwnd_of(raw);
                                        let mut wr = RECT::default();
                                        if unsafe { GetWindowRect(h, &mut wr).is_ok() } {
                                            let fr = extended_frame_rect(h).unwrap_or(wr);
                                            let pad = (fr.top - wr.top).clamp(0, 24);
                                            if fr.top < top_px {
                                                unsafe {
                                                    let _ = SetWindowPos(h, None, wr.left, top_px - pad, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            WmCmd::SetNoActivate(raw, no_act) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() {
                                    let cur = unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } as u64;
                                    let next = if no_act { cur | WS_EX_NOACTIVATE_BIT } else { cur & !WS_EX_NOACTIVATE_BIT };
                                    if next != cur {
                                        unsafe { SetWindowLongPtrW(h, GWL_EXSTYLE, next as isize); }
                                    }
                                }
                            }
                            WmCmd::PinToBottom(raw, bounds_opt) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() {
                                    st.own_desktop_hwnds.insert(raw);
                                    st.workerw.mark_bottom_lock();
                                    dirty = true;
                                    let floor = st.find_floor(raw);
                                    let safe = !floor.0.is_null() && st.is_safe_bottom(raw, floor);
                                    let after = st.resolve_safe_after(raw, floor);
                                    if let Some(b) = bounds_opt {
                                        let mut cur = RECT::default();
                                        let matches = unsafe { GetWindowRect(h, &mut cur).is_ok() }
                                            && cur.left == b.x && cur.top == b.y
                                            && cur.right - cur.left == b.w && cur.bottom - cur.top == b.h;
                                        unsafe {
                                            if matches && !safe {
                                                let _ = SetWindowPos(h, Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                                            } else if !matches && safe {
                                                let _ = SetWindowPos(h, None, b.x, b.y, b.w, b.h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                                            } else if !matches && !safe {
                                                let _ = SetWindowPos(h, Some(after), b.x, b.y, b.w, b.h, SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                                            }
                                        }
                                    } else if !safe {
                                        unsafe {
                                            let _ = SetWindowPos(h, Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
                                        }
                                    }
                                }
                            }
                            WmCmd::RaiseTopmost(raw, rect_opt) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() && unsafe { IsWindow(Some(h)).as_bool() } {
                                    let z_ok = is_topmost(h) && is_already_top_in_topmost_band(h);
                                    if let Some(r) = rect_opt {
                                        let rw = r.w.max(1);
                                        let rh = r.h.max(1);
                                        let mut cur = RECT::default();
                                        let has_cur = unsafe { GetWindowRect(h, &mut cur).is_ok() };
                                        let (cw, ch) = (cur.right - cur.left, cur.bottom - cur.top);
                                        if has_cur {
                                            if let Some((prev_rw, prev_rh)) = st.last_req_sizes.get(&raw).copied() {
                                                if cw != prev_rw || ch != prev_rh {
                                                    st.min_clamp_cache.insert(raw, (prev_rw, prev_rh, cw, ch));
                                                } else {
                                                    st.min_clamp_cache.remove(&raw);
                                                }
                                            }
                                        }
                                        let pos_ok = has_cur && cur.left == r.x && cur.top == r.y;
                                        let size_ok = has_cur
                                            && is_size_satisfied_or_clamped(
                                                rw,
                                                rh,
                                                cw,
                                                ch,
                                                st.min_clamp_cache.get(&raw).copied(),
                                            );
                                        if !(z_ok && pos_ok && size_ok) {
                                            let flags = SWP_NOACTIVATE
                                                | SWP_ASYNCWINDOWPOS
                                                | if pos_ok { SWP_NOMOVE } else { SET_WINDOW_POS_FLAGS(0) }
                                                | if size_ok { SWP_NOSIZE } else { SET_WINDOW_POS_FLAGS(0) }
                                                | if z_ok { SWP_NOZORDER } else { SET_WINDOW_POS_FLAGS(0) };
                                            let after = if z_ok { None } else { Some(HWND_TOPMOST) };
                                            if !size_ok {
                                                st.last_req_sizes.insert(raw, (rw, rh));
                                            }
                                            unsafe {
                                                let _ = SetWindowPos(h, after, r.x, r.y, rw, rh, flags);
                                            }
                                        }
                                    } else if !z_ok {
                                        unsafe {
                                            let _ = SetWindowPos(
                                                h,
                                                Some(HWND_TOPMOST),
                                                0,
                                                0,
                                                0,
                                                0,
                                                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                                            );
                                        }
                                    }
                                }
                            }
                            WmCmd::RaiseNonTopmost(raw, rect_opt) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() && unsafe { IsWindow(Some(h)).as_bool() } {
                                    let is_hung = unsafe { IsHungAppWindow(h).as_bool() };
                                    let z_check_rect = rect_opt.as_ref().map(|r| r.to_rect_px());
                                    let z_ok = !is_topmost(h)
                                        && is_already_top_non_topmost(h, z_check_rect);
                                    if let Some(r) = rect_opt {
                                        let rw = r.w.max(1);
                                        let rh = r.h.max(1);
                                        let mut cur = RECT::default();
                                        let has_cur = unsafe { GetWindowRect(h, &mut cur).is_ok() };
                                        let pos_ok = has_cur && cur.left == r.x && cur.top == r.y;
                                        let size_ok = has_cur
                                            && (cur.right - cur.left) == rw
                                            && (cur.bottom - cur.top) == rh;
                                        if let WindowPosAction::Apply(bits) =
                                            plan_raise_non_topmost_flags(
                                                true, pos_ok, size_ok, z_ok, is_hung,
                                            )
                                        {
                                            let after = if z_ok { None } else { Some(HWND_TOP) };
                                            unsafe {
                                                let _ = SetWindowPos(
                                                    h,
                                                    after,
                                                    r.x,
                                                    r.y,
                                                    rw,
                                                    rh,
                                                    SET_WINDOW_POS_FLAGS(bits),
                                                );
                                            }
                                        }
                                    } else if let WindowPosAction::Apply(bits) =
                                        plan_raise_non_topmost_flags(
                                            false, true, true, z_ok, is_hung,
                                        )
                                    {
                                        unsafe {
                                            let _ = SetWindowPos(
                                                h,
                                                Some(HWND_TOP),
                                                0,
                                                0,
                                                0,
                                                0,
                                                SET_WINDOW_POS_FLAGS(bits),
                                            );
                                        }
                                    }
                                }
                            }
                            WmCmd::EnforceBoundsTopmost(raw, r, force_topmost) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() && unsafe { IsWindow(Some(h)).as_bool() } {
                                    let rw = r.w.max(1);
                                    let rh = r.h.max(1);
                                    let mut cur = RECT::default();
                                    let has_cur = unsafe { GetWindowRect(h, &mut cur).is_ok() };
                                    let (cw, ch) = (cur.right - cur.left, cur.bottom - cur.top);
                                    if has_cur {
                                        if let Some((prev_rw, prev_rh)) = st.last_req_sizes.get(&raw).copied() {
                                            if cw != prev_rw || ch != prev_rh {
                                                st.min_clamp_cache.insert(raw, (prev_rw, prev_rh, cw, ch));
                                            } else {
                                                st.min_clamp_cache.remove(&raw);
                                            }
                                        }
                                    }
                                    let pos_ok = has_cur && cur.left == r.x && cur.top == r.y;
                                    let size_ok = has_cur
                                        && is_size_satisfied_or_clamped(
                                            rw,
                                            rh,
                                            cw,
                                            ch,
                                            st.min_clamp_cache.get(&raw).copied(),
                                        );
                                    let z_ok = !force_topmost
                                        && is_topmost(h)
                                        && is_already_top_in_topmost_band(h);
                                    if !(pos_ok && size_ok && z_ok) {
                                        let flags = SWP_NOACTIVATE
                                            | SWP_ASYNCWINDOWPOS
                                            | if pos_ok { SWP_NOMOVE } else { SET_WINDOW_POS_FLAGS(0) }
                                            | if size_ok { SWP_NOSIZE } else { SET_WINDOW_POS_FLAGS(0) }
                                            | if z_ok { SWP_NOZORDER } else { SET_WINDOW_POS_FLAGS(0) };
                                        let after = if z_ok { None } else { Some(HWND_TOPMOST) };
                                        if !size_ok {
                                            st.last_req_sizes.insert(raw, (rw, rh));
                                        }
                                        unsafe {
                                            let _ = SetWindowPos(h, after, r.x, r.y, rw, rh, flags);
                                        }
                                    }
                                }
                            }
                            WmCmd::Focus(raw) => {
                                let _ = st.focus_hwnd(hwnd_of(raw));
                                dirty = true;
                            }
                            WmCmd::Close(raw) => {
                                unsafe { let _ = PostMessageW(Some(hwnd_of(raw)), WM_CLOSE, WPARAM(0), LPARAM(0)); }
                                dirty = true;
                            }
                            WmCmd::Minimize(raw) => {
                                let h = hwnd_of(raw);
                                unsafe {
                                    if IsHungAppWindow(h).as_bool() {
                                        let _ = ShowWindowAsync(h, SW_MINIMIZE);
                                    } else {
                                        let _ = ShowWindow(h, SW_MINIMIZE);
                                    }
                                }
                                dirty = true;
                            }
                            WmCmd::Maximize(raw) => {
                                let h = hwnd_of(raw);
                                unsafe {
                                    if IsHungAppWindow(h).as_bool() {
                                        let _ = ShowWindowAsync(h, SW_MAXIMIZE);
                                    } else {
                                        let _ = ShowWindow(h, SW_MAXIMIZE);
                                    }
                                }
                                let _ = st.focus_hwnd(h);
                                dirty = true;
                            }
                            WmCmd::Restore(raw) => {
                                let h = hwnd_of(raw);
                                unsafe {
                                    if IsHungAppWindow(h).as_bool() {
                                        let _ = ShowWindowAsync(h, SW_RESTORE);
                                    } else {
                                        let _ = ShowWindow(h, SW_RESTORE);
                                    }
                                }
                                dirty = true;
                            }
                            WmCmd::Move(raw, r) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() && unsafe { IsWindow(Some(h)).as_bool() } {
                                    let is_hung = unsafe { IsHungAppWindow(h).as_bool() };
                                    if st.place_managed_window(h, &r, None, is_hung, true).mutated {
                                        dirty = true;
                                    }
                                }
                            }
                            WmCmd::ParkOffscreen(raw, w, ht) => {
                                let h = hwnd_of(raw);
                                if !h.0.is_null() && unsafe { IsWindow(Some(h)).as_bool() } {
                                    if unsafe { IsZoomed(h).as_bool() } {
                                        unsafe { let _ = ShowWindowAsync(h, SW_SHOWNOACTIVATE); }
                                    }
                                    let (vx, vy) = unsafe {
                                        (
                                            GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_XVIRTUALSCREEN),
                                            GetSystemMetrics(windows::Win32::UI::WindowsAndMessaging::SM_YVIRTUALSCREEN),
                                        )
                                    };
                                    let pw = w.max(200);
                                    let ph = ht.max(150);
                                    unsafe {
                                        let _ = SetWindowPos(h, Some(HWND_BOTTOM), vx - pw.max(800) - 180, vy + 40, pw, ph, SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS);
                                    }
                                }
                            }
                            WmCmd::ShowDesktopBatch(mins, rests, focus_opt) => {
                                for raw in mins {
                                    unsafe { let _ = ShowWindowAsync(hwnd_of(raw), SW_SHOWMINNOACTIVE); }
                                }
                                for raw in rests {
                                    let h = hwnd_of(raw);
                                    if unsafe { IsWindow(Some(h)).as_bool() && IsIconic(h).as_bool() } {
                                        unsafe { let _ = ShowWindowAsync(h, SW_RESTORE); }
                                    }
                                }
                                if let Some(raw_f) = focus_opt {
                                    let h = hwnd_of(raw_f);
                                    if unsafe { IsWindow(Some(h)).as_bool() } {
                                        let _ = st.focus_hwnd(h);
                                    }
                                }
                                dirty = true;
                            }
                            WmCmd::ResolveRuleTarget(raw, reply) => {
                                let _ = reply.send(st.resolve_rule_target(raw));
                            }
                            WmCmd::AttachDesktop(raw, bounds_opt, reply) => {
                                let s = st.workerw.attach_desktop(raw, bounds_opt.map(|b| b.to_rect_px()));
                                let _ = reply.send(serde_json::to_value(s).unwrap_or(Value::Null));
                                dirty = true;
                            }
                            WmCmd::DetachDesktop(raw, reply) => {
                                st.own_desktop_hwnds.remove(&raw);
                                let s = st.workerw.detach_desktop(raw);
                                let _ = reply.send(serde_json::to_value(s).unwrap_or(Value::Null));
                                dirty = true;
                            }
                            WmCmd::DesktopStatus(reply) => {
                                let _ = reply.send(serde_json::to_value(st.workerw.status()).unwrap_or(Value::Null));
                            }
                            WmCmd::Stop => break,
                        }
                    }
                })
                .map_err(|e| format!("failed to spawn winevent-wm thread: {e}"))?;

            Ok(Self {
                tx,
                snapshot,
                handle: Some(handle),
            })
        }

        pub fn snapshot(&self) -> WmMirrorSnapshot {
            self.snapshot.lock().map(|g| g.clone()).unwrap_or_default()
        }
        pub fn request_mirror_refresh(&self) {
            let _ = self.tx.send(WmCmd::RefreshMirror(None));
        }
        pub fn refresh_mirror_async(&self) -> oneshot::Receiver<WmMirrorSnapshot> {
            let (tx, rx) = oneshot::channel();
            let _ = self.tx.send(WmCmd::RefreshMirror(Some(tx)));
            rx
        }
        pub fn set_config(&self, cfg: WmConfigUpdate) {
            let _ = self.tx.send(WmCmd::SetConfig(cfg));
        }
        pub fn apply_rects(&self, list: Vec<WmPlacement>) {
            let _ = self.tx.send(WmCmd::ApplyRects(list));
        }
        pub fn apply_stack(&self, list: Vec<WmPlacement>, after: Option<u64>) {
            let _ = self.tx.send(WmCmd::ApplyStack(list, after));
        }
        pub fn place_after(&self, hwnd: u64, after: u64) {
            let _ = self.tx.send(WmCmd::PlaceAfter(hwnd, after));
        }
        pub fn nudge_below(&self, top_px: i32, display_id: Option<String>) {
            let _ = self.tx.send(WmCmd::NudgeBelow(top_px, display_id));
        }
        pub fn set_no_activate(&self, hwnd: u64, no_act: bool) {
            let _ = self.tx.send(WmCmd::SetNoActivate(hwnd, no_act));
        }
        pub fn pin_to_bottom(&self, hwnd: u64, bounds: Option<SimpleRectJson>) {
            let _ = self.tx.send(WmCmd::PinToBottom(hwnd, bounds));
        }
        pub fn raise_topmost(&self, hwnd: u64, rect: Option<SimpleRectJson>) {
            let _ = self.tx.send(WmCmd::RaiseTopmost(hwnd, rect));
        }
        pub fn raise_non_topmost(&self, hwnd: u64, rect: Option<SimpleRectJson>) {
            let _ = self.tx.send(WmCmd::RaiseNonTopmost(hwnd, rect));
        }
        pub fn enforce_bounds_topmost(&self, hwnd: u64, rect: SimpleRectJson, force_topmost: bool) {
            let _ = self.tx.send(WmCmd::EnforceBoundsTopmost(hwnd, rect, force_topmost));
        }
        pub fn focus(&self, hwnd: u64) {
            let _ = self.tx.send(WmCmd::Focus(hwnd));
        }
        pub fn close(&self, hwnd: u64) {
            let _ = self.tx.send(WmCmd::Close(hwnd));
        }
        pub fn minimize(&self, hwnd: u64) {
            let _ = self.tx.send(WmCmd::Minimize(hwnd));
        }
        pub fn maximize(&self, hwnd: u64) {
            let _ = self.tx.send(WmCmd::Maximize(hwnd));
        }
        pub fn restore(&self, hwnd: u64) {
            let _ = self.tx.send(WmCmd::Restore(hwnd));
        }
        pub fn move_window(&self, hwnd: u64, rect: SimpleRectJson) {
            let _ = self.tx.send(WmCmd::Move(hwnd, rect));
        }
        pub fn park_offscreen(&self, hwnd: u64, w: i32, h: i32) {
            let _ = self.tx.send(WmCmd::ParkOffscreen(hwnd, w, h));
        }
        pub fn show_desktop_batch(&self, mins: Vec<u64>, rests: Vec<u64>, focus: Option<u64>) {
            let _ = self.tx.send(WmCmd::ShowDesktopBatch(mins, rests, focus));
        }
        pub fn resolve_rule_target_async(&self, hwnd: u64) -> oneshot::Receiver<Option<Value>> {
            let (tx, rx) = oneshot::channel();
            let _ = self.tx.send(WmCmd::ResolveRuleTarget(hwnd, tx));
            rx
        }
        pub fn attach_desktop_async(&self, hwnd: u64, bounds: Option<SimpleRectJson>) -> oneshot::Receiver<Value> {
            let (tx, rx) = oneshot::channel();
            let _ = self.tx.send(WmCmd::AttachDesktop(hwnd, bounds, tx));
            rx
        }
        pub fn detach_desktop_async(&self, hwnd: u64) -> oneshot::Receiver<Value> {
            let (tx, rx) = oneshot::channel();
            let _ = self.tx.send(WmCmd::DetachDesktop(hwnd, tx));
            rx
        }
        pub fn desktop_status_async(&self) -> oneshot::Receiver<Value> {
            let (tx, rx) = oneshot::channel();
            let _ = self.tx.send(WmCmd::DesktopStatus(tx));
            rx
        }
        pub fn stop(&mut self) {
            let _ = self.tx.send(WmCmd::Stop);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for WmQueue {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

#[cfg(windows)]
pub use imp::WmQueue;

#[cfg(not(windows))]
pub struct WmQueue;

#[cfg(not(windows))]
impl WmQueue {
    pub fn start(_electron_pid: u32, _cb: Arc<dyn WmQueueCallbacks>) -> Result<Self, String> {
        Ok(Self)
    }
    pub fn snapshot(&self) -> WmMirrorSnapshot { WmMirrorSnapshot::default() }
    pub fn request_mirror_refresh(&self) {}
    pub fn refresh_mirror_async(&self) -> oneshot::Receiver<WmMirrorSnapshot> {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(WmMirrorSnapshot::default());
        rx
    }
    pub fn set_config(&self, _cfg: WmConfigUpdate) {}
    pub fn apply_rects(&self, _list: Vec<WmPlacement>) {}
    pub fn apply_stack(&self, _list: Vec<WmPlacement>, _after: Option<u64>) {}
    pub fn place_after(&self, _hwnd: u64, _after: u64) {}
    pub fn nudge_below(&self, _top_px: i32, _display_id: Option<String>) {}
    pub fn set_no_activate(&self, _hwnd: u64, _no_act: bool) {}
    pub fn pin_to_bottom(&self, _hwnd: u64, _bounds: Option<SimpleRectJson>) {}
    pub fn raise_topmost(&self, _hwnd: u64, _rect: Option<SimpleRectJson>) {}
    pub fn raise_non_topmost(&self, _hwnd: u64, _rect: Option<SimpleRectJson>) {}
    pub fn enforce_bounds_topmost(&self, _hwnd: u64, _rect: SimpleRectJson, _force: bool) {}
    pub fn focus(&self, _hwnd: u64) {}
    pub fn close(&self, _hwnd: u64) {}
    pub fn minimize(&self, _hwnd: u64) {}
    pub fn maximize(&self, _hwnd: u64) {}
    pub fn restore(&self, _hwnd: u64) {}
    pub fn move_window(&self, _hwnd: u64, _rect: SimpleRectJson) {}
    pub fn park_offscreen(&self, _hwnd: u64, _w: i32, _h: i32) {}
    pub fn show_desktop_batch(&self, _mins: Vec<u64>, _rests: Vec<u64>, _focus: Option<u64>) {}
    pub fn resolve_rule_target_async(&self, _hwnd: u64) -> oneshot::Receiver<Option<Value>> {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(None);
        rx
    }
    pub fn attach_desktop_async(&self, _hwnd: u64, _bounds: Option<SimpleRectJson>) -> oneshot::Receiver<Value> {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(json!({ "supported": false, "attached": false, "mode": "detached", "message": "unsupported" }));
        rx
    }
    pub fn detach_desktop_async(&self, _hwnd: u64) -> oneshot::Receiver<Value> {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(json!({ "supported": false, "attached": false, "mode": "detached", "message": "unsupported" }));
        rx
    }
    pub fn desktop_status_async(&self) -> oneshot::Receiver<Value> {
        let (tx, rx) = oneshot::channel();
        let _ = tx.send(json!({ "supported": false, "attached": false, "mode": "detached", "message": "unsupported" }));
        rx
    }
    pub fn stop(&mut self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_stationary_window_with_matching_z_order() {
        assert_eq!(
            plan_window_pos_flags(false, false, false, false, true, true, false, false),
            WindowPosAction::Skip
        );
        assert_eq!(
            plan_window_pos_flags(false, false, false, false, false, false, false, true),
            WindowPosAction::Skip
        );
    }

    #[test]
    fn never_sets_framechanged_for_z_order_only_or_move_only_or_normal_resize() {
        let z_only = plan_window_pos_flags(false, false, false, false, true, false, false, false);
        assert_eq!(
            z_only,
            WindowPosAction::Apply(
                SWP_NOACTIVATE_BIT | SWP_NOOWNERZORDER_BIT | SWP_NOSIZE_BIT | SWP_NOMOVE_BIT
            )
        );

        let slide_move = plan_window_pos_flags(false, false, true, false, true, true, false, false);
        assert_eq!(
            slide_move,
            WindowPosAction::Apply(
                SWP_NOACTIVATE_BIT | SWP_NOOWNERZORDER_BIT | SWP_NOZORDER_BIT | SWP_NOSIZE_BIT
            )
        );

        let resize = plan_window_pos_flags(false, false, false, true, false, false, false, true);
        let WindowPosAction::Apply(resize_bits) = resize else {
            panic!("expected Apply");
        };
        assert_eq!(resize_bits & SWP_NOSIZE_BIT, 0);
        assert_eq!(resize_bits & SWP_FRAMECHANGED_BIT, 0);
        assert_ne!(resize_bits & SWP_NOMOVE_BIT, 0);
        assert_ne!(resize_bits & SWP_NOZORDER_BIT, 0);
        assert_ne!(resize_bits & SWP_ASYNCWINDOWPOS_BIT, 0);
    }

    #[test]
    fn sets_framechanged_only_for_unmaximize_or_dpi_change() {
        let WindowPosAction::Apply(unmax_bits) =
            plan_window_pos_flags(true, false, false, false, true, true, false, false)
        else {
            panic!("expected Apply");
        };
        assert_ne!(unmax_bits & SWP_FRAMECHANGED_BIT, 0);
        assert_eq!(unmax_bits & SWP_NOSIZE_BIT, 0);
        assert_eq!(unmax_bits & SWP_NOMOVE_BIT, 0);

        let WindowPosAction::Apply(dpi_bits) =
            plan_window_pos_flags(false, true, false, false, false, false, false, true)
        else {
            panic!("expected Apply");
        };
        assert_ne!(dpi_bits & SWP_FRAMECHANGED_BIT, 0);
        assert_eq!(dpi_bits & SWP_NOSIZE_BIT, 0);
        assert_eq!(dpi_bits & SWP_NOMOVE_BIT, 0);
    }

    #[test]
    fn rects_intersect_separates_disjoint_monitors_and_detects_overlap() {
        let d1_chrome = RectPx { left: 529, top: 216, right: 3383, bottom: 1918 };
        let d2_wt = RectPx { left: 4206, top: 144, right: 6147, bottom: 1280 };
        let d2_code = RectPx { left: 4151, top: 144, right: 6090, bottom: 1279 };
        let edge_touching = RectPx { left: 3840, top: 0, right: 6400, bottom: 1440 };
        let d1_full = RectPx { left: 0, top: 0, right: 3840, bottom: 2160 };
        assert!(!rects_intersect(d1_chrome, d2_wt));
        assert!(!rects_intersect(d1_full, edge_touching));
        assert!(rects_intersect(d2_wt, d2_code));
    }

    #[test]
    fn clamped_window_size_prevents_redundant_topbar_resize() {
        assert!(is_size_satisfied_or_clamped(2560, 40, 2560, 40, None));
        assert!(!is_size_satisfied_or_clamped(2560, 40, 2560, 56, None));
        assert!(is_size_satisfied_or_clamped(
            2560,
            40,
            2560,
            56,
            Some((2560, 40, 2560, 56))
        ));
        assert!(!is_size_satisfied_or_clamped(
            2560,
            48,
            2560,
            56,
            Some((2560, 40, 2560, 56))
        ));
    }

    #[test]
    fn resolve_stack_anchor_never_promotes_missing_explicit_anchor_to_top() {
        assert_eq!(resolve_stack_anchor(None, false), StackAnchorResolution::Top);
        assert_eq!(
            resolve_stack_anchor(Some(9999), true),
            StackAnchorResolution::After(9999)
        );
        assert_eq!(
            resolve_stack_anchor(Some(9999), false),
            StackAnchorResolution::NoZOrderLead
        );
        assert_eq!(
            resolve_stack_anchor(Some(0), true),
            StackAnchorResolution::NoZOrderLead
        );
    }

    #[test]
    fn plan_raise_non_topmost_flags_is_synchronous_for_responsive_windows() {
        assert_eq!(
            plan_raise_non_topmost_flags(false, true, true, true, false),
            WindowPosAction::Skip
        );
        assert_eq!(
            plan_raise_non_topmost_flags(true, true, true, true, false),
            WindowPosAction::Skip
        );

        let responsive_no_rect = plan_raise_non_topmost_flags(false, true, true, false, false);
        assert_eq!(
            responsive_no_rect,
            WindowPosAction::Apply(SWP_NOACTIVATE_BIT | SWP_NOMOVE_BIT | SWP_NOSIZE_BIT)
        );

        let responsive_with_rect = plan_raise_non_topmost_flags(true, false, false, false, false);
        assert_eq!(responsive_with_rect, WindowPosAction::Apply(SWP_NOACTIVATE_BIT));

        let hung_no_rect = plan_raise_non_topmost_flags(false, true, true, false, true);
        assert_eq!(
            hung_no_rect,
            WindowPosAction::Apply(
                SWP_NOACTIVATE_BIT | SWP_ASYNCWINDOWPOS_BIT | SWP_NOMOVE_BIT | SWP_NOSIZE_BIT
            )
        );
    }

    #[test]
    fn should_refresh_for_fg_geom_detects_maximize_and_rect_changes() {
        let base = ExternalFgGeom {
            hwnd: 100,
            is_maximized: false,
            left: 100,
            top: 100,
            right: 1200,
            bottom: 800,
        };
        assert!(!should_refresh_for_fg_geom(Some(base), Some(base)));
        assert!(!should_refresh_for_fg_geom(Some(base), None));
        assert!(!should_refresh_for_fg_geom(None, None));
        assert!(should_refresh_for_fg_geom(None, Some(base)));

        let maximized = ExternalFgGeom {
            is_maximized: true,
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
            ..base
        };
        assert!(should_refresh_for_fg_geom(Some(base), Some(maximized)));
        assert!(should_refresh_for_fg_geom(Some(maximized), Some(base)));

        let resized = ExternalFgGeom { right: 1400, ..base };
        assert!(should_refresh_for_fg_geom(Some(base), Some(resized)));
    }
}
