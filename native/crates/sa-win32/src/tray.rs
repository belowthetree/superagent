//! Protocol-level `Shell_TrayWnd` + `TaskbandHWND` tray proxy (`docs/19` §6.2).
//! Runs on its own dedicated `tray-proxy` thread with ZERO shared locks against `explorer-queue`
//! (reads only lock-free `ShellTrayAtomics`) and NEVER calls `FindWindowW("Shell_TrayWnd", NULL)`.

use sa_core::RectPx;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(not(windows))]
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayRectReport {
    pub id: String,
    pub rect_px: RectPx,
}

pub trait TrayProxyCallbacks: Send + Sync + 'static {
    fn on_tray_snapshot(&self, icons: Vec<Value>, badges: Vec<Value>, progress: Vec<Value>);
}

#[cfg(windows)]
mod imp {
    use super::{TrayProxyCallbacks, TrayRectReport};
    use crate::taskbar::ShellTrayAtomics;
    use sa_core::{
        pack_notify_icon_rect_lresult, parse_appbar_msg_data, parse_notify_icon_rect_query,
        parse_shell_tray_data, RectPx, TrayIconStore, NIF_ICON, NOTIFYICON_VERSION_4,
    };
    use serde_json::Value;
    use std::collections::{HashMap, VecDeque};
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use windows::core::{w, BOOL, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, WPARAM,
    };
    use windows::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows::Win32::System::LibraryLoader::{
        GetModuleHandleW, GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::System::Threading::{
        CreateEventW, GetCurrentProcessId, OpenProcess, QueryFullProcessImageNameW, SetEvent,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW,
        DestroyWindow, DispatchMessageW, EnumWindows, GetCursorPos, GetPropW,
        GetWindowThreadProcessId, IsWindow, MsgWaitForMultipleObjectsEx, PeekMessageW,
        PostMessageW, RegisterClassW, RegisterWindowMessageW, RemovePropW, SendMessageTimeoutW,
        SendNotifyMessageW, SetForegroundWindow, SetPropW, TranslateMessage, ASFW_ANY,
        HWND_BROADCAST, MSG, MSGFLT_ALLOW, MWMO_INPUTAVAILABLE, PM_REMOVE, QS_ALLINPUT,
        SMTO_ABORTIFHUNG, SMTO_NORMAL, WM_COPYDATA, WM_LBUTTONDOWN, WM_LBUTTONUP,
        WM_RBUTTONDOWN, WM_RBUTTONUP, WM_USER, WNDCLASSW, WS_CHILD, WS_EX_NOACTIVATE,
        WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP,
    };

    const REAL_TASKS_PROP: PCWSTR = w!("Superagent.RealTasks");
    const TASKBAND_PROP: PCWSTR = w!("TaskbandHWND");
    const PROXY_CLASS: PCWSTR = w!("Shell_TrayWnd");
    const NOTIFY_CHILD_CLASS: PCWSTR = w!("TrayNotifyWnd");
    const TASKS_CLASS: PCWSTR = w!("SuperagentTasks");

    const ABM_GETAUTOHIDEBAR: u32 = 7;
    const ABM_GETAUTOHIDEBAREX: u32 = 11;
    const NIN_SELECT: u32 = WM_USER;
    const WM_CONTEXTMENU_MSG: u32 = 0x007B;
    const WM_TASKBAND_PROGRESS_VAL: u32 = WM_USER + 64;
    const WM_TASKBAND_PROGRESS_STATE: u32 = WM_USER + 65;
    const WM_TASKBAND_OVERLAY_ICON: u32 = WM_USER + 79;

    const BACKFILL_DELAYS_MS: [u64; 3] = [3_000, 12_000, 40_000];
    const MAX_BACKFILL_PER_HWND: u8 = 8;

    fn encode_base64(input: &[u8]) -> String {
        const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        for chunk in input.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
            let triple = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
            out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
            out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3F) as usize] as char } else { '=' });
            out.push(if chunk.len() > 2 { TABLE[(triple & 0x3F) as usize] as char } else { '=' });
        }
        out
    }

    type SHAllocSharedFn = unsafe extern "system" fn(*const c_void, u32, u32) -> HANDLE;
    type SHLockSharedFn = unsafe extern "system" fn(HANDLE, u32) -> *mut c_void;
    type SHUnlockSharedFn = unsafe extern "system" fn(*mut c_void) -> BOOL;
    type SHFreeSharedFn = unsafe extern "system" fn(HANDLE, u32) -> BOOL;

    struct ShlwapiShared {
        alloc: SHAllocSharedFn,
        lock: SHLockSharedFn,
        unlock: SHUnlockSharedFn,
        free: SHFreeSharedFn,
    }

    fn shlwapi_shared() -> Option<&'static ShlwapiShared> {
        static CACHE: OnceLock<Option<ShlwapiShared>> = OnceLock::new();
        CACHE.get_or_init(|| unsafe {
            let hmod = LoadLibraryExW(w!("shlwapi.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let p7 = GetProcAddress(hmod, PCSTR(7usize as *const u8))?;
            let p8 = GetProcAddress(hmod, PCSTR(8usize as *const u8))?;
            let p9 = GetProcAddress(hmod, PCSTR(9usize as *const u8))?;
            let p10 = GetProcAddress(hmod, PCSTR(10usize as *const u8))?;
            Some(ShlwapiShared {
                alloc: std::mem::transmute::<unsafe extern "system" fn() -> isize, SHAllocSharedFn>(p7),
                lock: std::mem::transmute::<unsafe extern "system" fn() -> isize, SHLockSharedFn>(p8),
                unlock: std::mem::transmute::<unsafe extern "system" fn() -> isize, SHUnlockSharedFn>(p9),
                free: std::mem::transmute::<unsafe extern "system" fn() -> isize, SHFreeSharedFn>(p10),
            })
        }).as_ref()
    }

    fn allow_tray_messages(hwnd: HWND, taskbar_created: u32, taskbar_btn_created: u32) {
        unsafe {
            let _ = ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, None);
            for msg in WM_USER..=(WM_USER + 1024) {
                let _ = ChangeWindowMessageFilterEx(hwnd, msg, MSGFLT_ALLOW, None);
            }
            if taskbar_created != 0 {
                let _ = ChangeWindowMessageFilterEx(hwnd, taskbar_created, MSGFLT_ALLOW, None);
            }
            if taskbar_btn_created != 0 {
                let _ = ChangeWindowMessageFilterEx(hwnd, taskbar_btn_created, MSGFLT_ALLOW, None);
            }
        }
    }

    fn query_exe_path(pid: u32, cache: &mut HashMap<u32, Option<String>>) -> Option<String> {
        if pid == 0 {
            return None;
        }
        if let Some(hit) = cache.get(&pid) {
            return hit.clone();
        }
        let mut exe = None;
        if let Ok(proc_h) = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
            let mut buf = [0u16; 520];
            let mut len = buf.len() as u32;
            if unsafe {
                QueryFullProcessImageNameW(
                    proc_h,
                    PROCESS_NAME_WIN32,
                    windows::core::PWSTR(buf.as_mut_ptr()),
                    &mut len,
                )
            }
            .is_ok()
                && len > 0
            {
                exe = Some(String::from_utf16_lossy(&buf[..len as usize]));
            }
            unsafe {
                let _ = CloseHandle(proc_h);
            }
        }
        if cache.len() >= 512 {
            cache.clear();
        }
        cache.insert(pid, exe.clone());
        exe
    }

    fn forward_copydata(target: HWND, from: HWND, cds: &COPYDATASTRUCT) -> isize {
        let mut out = 0usize;
        let ok = unsafe {
            SendMessageTimeoutW(
                target,
                WM_COPYDATA,
                WPARAM(from.0 as usize),
                LPARAM(cds as *const COPYDATASTRUCT as isize),
                SMTO_ABORTIFHUNG | SMTO_NORMAL,
                1500,
                Some(&mut out),
            )
        };
        if ok.0 == 0 { 0 } else { out as isize }
    }

    /// Restores Explorer's original `TaskbandHWND` property from `Superagent.RealTasks`.
    /// Safe to invoke from daemon shutdown, `--watch`, or `--restore`.
    pub fn restore_taskband_prop() {
        for tray in crate::taskbar::_enum_explorer_taskbars() {
            unsafe {
                let saved = GetPropW(tray.hwnd, REAL_TASKS_PROP);
                if !saved.0.is_null() {
                    let _ = SetPropW(tray.hwnd, TASKBAND_PROP, Some(saved));
                    let _ = RemovePropW(tray.hwnd, REAL_TASKS_PROP);
                }
            }
        }
    }

    enum TrayCmd {
        Invoke {
            id: String,
            screen_x: Option<i32>,
            screen_y: Option<i32>,
            reply: tokio::sync::oneshot::Sender<bool>,
        },
        ContextMenu {
            id: String,
            screen_x: Option<i32>,
            screen_y: Option<i32>,
            reply: tokio::sync::oneshot::Sender<bool>,
        },
        ReportRects {
            rects: Vec<TrayRectReport>,
            fallback_rect: Option<RectPx>,
        },
        GetSnapshot {
            reply: tokio::sync::oneshot::Sender<(Vec<Value>, Vec<Value>, Vec<Value>)>,
        },
        Stop,
    }

    struct SharedTrayState {
        cmds: Mutex<VecDeque<TrayCmd>>,
        wake_evt: HANDLE,
        snapshot: Mutex<(Vec<Value>, Vec<Value>, Vec<Value>)>,
    }

    unsafe impl Send for SharedTrayState {}
    unsafe impl Sync for SharedTrayState {}

    struct TrayThreadCtx {
        atomics: Arc<ShellTrayAtomics>,
        callbacks: Arc<dyn TrayProxyCallbacks>,
        shared: Arc<SharedTrayState>,
        store: TrayIconStore,
        exe_cache: HashMap<u32, Option<String>>,
        fallback_rect: Option<RectPx>,
        proxy_hwnd: HWND,
        tasks_hwnd: HWND,
        real_tasks_hwnd: HWND,
        taskbar_created_msg: u32,
        taskbar_btn_created_msg: u32,
        dirty: bool,
        last_emit_tick: u64,
        last_prune_tick: u64,
        started_tick: u64,
        backfill_stage: usize,
        backfill_counts: HashMap<usize, u8>,
        electron_pid: u32,
    }

    thread_local! {
        static ACTIVE_TRAY_CTX: std::cell::Cell<*mut TrayThreadCtx> = const { std::cell::Cell::new(std::ptr::null_mut()) };
    }

    impl TrayThreadCtx {
        fn resolve_real_explorer(&self) -> (HWND, u32) {
            let self_pid = unsafe { GetCurrentProcessId() };
            let cached_h = HWND(self.atomics.real_explorer_tray.load(Ordering::Acquire) as *mut c_void);
            let cached_pid = self.atomics.real_explorer_pid.load(Ordering::Acquire);
            if !cached_h.0.is_null()
                && cached_pid != 0
                && cached_pid != self_pid
                && unsafe { IsWindow(Some(cached_h)).as_bool() }
            {
                let mut actual_pid = 0u32;
                unsafe {
                    GetWindowThreadProcessId(cached_h, Some(&mut actual_pid));
                }
                if actual_pid == cached_pid {
                    return (cached_h, cached_pid);
                }
            }
            if let Some(h) = crate::taskbar::get_primary_explorer_taskbar() {
                let mut pid = 0u32;
                unsafe {
                    GetWindowThreadProcessId(h, Some(&mut pid));
                }
                self.atomics.set_real_explorer(h.0 as usize, pid);
                return (h, pid);
            }
            (HWND(std::ptr::null_mut()), 0)
        }

        fn install_taskband_proxy(&mut self) {
            let (real_tray, _) = self.resolve_real_explorer();
            if real_tray.0.is_null() || self.tasks_hwnd.0.is_null() {
                return;
            }
            unsafe {
                let existing_backup = GetPropW(real_tray, REAL_TASKS_PROP);
                if existing_backup.0.is_null() {
                    let orig = GetPropW(real_tray, TASKBAND_PROP);
                    if !orig.0.is_null() && orig.0 != self.tasks_hwnd.0 {
                        self.real_tasks_hwnd = HWND(orig.0);
                        let _ = SetPropW(real_tray, REAL_TASKS_PROP, Some(orig));
                    }
                } else {
                    self.real_tasks_hwnd = HWND(existing_backup.0);
                }
                let _ = SetPropW(real_tray, TASKBAND_PROP, Some(HANDLE(self.tasks_hwnd.0)));
                let _ = SetPropW(self.proxy_hwnd, TASKBAND_PROP, Some(HANDLE(self.tasks_hwnd.0)));
            }
        }

        fn snapshot_values(&self) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
            let icons = self
                .store
                .snapshot_icons()
                .into_iter()
                .filter_map(|r| serde_json::to_value(r).ok())
                .collect();
            let badges = self
                .store
                .snapshot_badges()
                .into_iter()
                .filter_map(|b| serde_json::to_value(b).ok())
                .collect();
            let progress = self
                .store
                .snapshot_progress()
                .into_iter()
                .filter_map(|p| serde_json::to_value(p).ok())
                .collect();
            (icons, badges, progress)
        }

        fn flush_snapshot(&mut self) {
            self.dirty = false;
            self.last_emit_tick = unsafe { GetTickCount64() };
            let snap = self.snapshot_values();
            if let Ok(mut g) = self.shared.snapshot.lock() {
                *g = snap.clone();
            }
            self.callbacks.on_tray_snapshot(snap.0, snap.1, snap.2);
        }

        fn handle_notify_icon_data(&mut self, from_hwnd: HWND, cds: &COPYDATASTRUCT) -> isize {
            let raw = if !cds.lpData.is_null() && cds.cbData > 0 && cds.cbData <= 64 * 1024 {
                unsafe { std::slice::from_raw_parts(cds.lpData as *const u8, cds.cbData as usize) }
            } else {
                &[]
            };
            if let Some(pkt) = parse_shell_tray_data(raw) {
                let mut owner_pid = 0u32;
                let pid_src = if pkt.hwnd != 0 { HWND(pkt.hwnd as usize as *mut c_void) } else { from_hwnd };
                if !pid_src.0.is_null() {
                    unsafe {
                        GetWindowThreadProcessId(pid_src, Some(&mut owner_pid));
                    }
                }
                let exe_path = query_exe_path(owner_pid, &mut self.exe_cache);
                let now_ms = unsafe { GetTickCount64() };
                if let Some(id) = self.store.apply_packet(&pkt, owner_pid, exe_path, now_ms) {
                    if (pkt.flags & NIF_ICON) != 0 && pkt.hicon != 0 {
                        // Re-extract on every NIF_ICON update so reused HICON handles never stay stale.
                        let hicon = windows::Win32::UI::WindowsAndMessaging::HICON(pkt.hicon as usize as *mut c_void);
                        let png_b64 = crate::png::hicon_to_png(hicon, 32).map(|b| encode_base64(&b));
                        self.store.set_icon_png(&id, png_b64);
                    }
                    self.dirty = true;
                }
            }
            let (real_tray, _) = self.resolve_real_explorer();
            if !real_tray.0.is_null() && real_tray != self.proxy_hwnd {
                forward_copydata(real_tray, from_hwnd, cds)
            } else {
                1
            }
        }

        fn handle_rect_query(&mut self, from_hwnd: HWND, cds: &COPYDATASTRUCT) -> isize {
            let raw = if !cds.lpData.is_null() && cds.cbData > 0 && cds.cbData <= 1024 {
                unsafe { std::slice::from_raw_parts(cds.lpData as *const u8, cds.cbData as usize) }
            } else {
                &[]
            };
            if let Some(q) = parse_notify_icon_rect_query(raw) {
                if let Some(rect) = self.store.lookup_rect(&q).or(self.fallback_rect) {
                    return pack_notify_icon_rect_lresult(rect, q.part);
                }
            }
            let (real_tray, _) = self.resolve_real_explorer();
            if !real_tray.0.is_null() && real_tray != self.proxy_hwnd {
                forward_copydata(real_tray, from_hwnd, cds)
            } else {
                0
            }
        }

        fn handle_appbar_copydata(&mut self, from_hwnd: HWND, cds: &COPYDATASTRUCT) -> isize {
            let self_pid = unsafe { GetCurrentProcessId() };
            let (real_tray, real_pid) = self.resolve_real_explorer();
            if real_tray.0.is_null() || real_tray == self.proxy_hwnd || real_pid == 0 || real_pid == self_pid {
                return 0;
            }
            let raw = if !cds.lpData.is_null() && cds.cbData > 0 && cds.cbData <= 4096 {
                unsafe { std::slice::from_raw_parts(cds.lpData as *const u8, cds.cbData as usize) }
            } else {
                return forward_copydata(real_tray, from_hwnd, cds);
            };
            let parsed = parse_appbar_msg_data(raw);

            let res = if let Some(p) = parsed {
                if p.h_shared_memory != 0 && p.dw_source_process_id != 0 {
                    if let Some(sh) = shlwapi_shared() {
                        unsafe {
                            let caller_ptr = (sh.lock)(
                                HANDLE(p.h_shared_memory as usize as *mut c_void),
                                p.dw_source_process_id,
                            );
                            if !caller_ptr.is_null() {
                                let caller_slice =
                                    std::slice::from_raw_parts_mut(caller_ptr as *mut u8, p.abd_len);
                                // Allocate in THIS process (self_pid) so freeing on timeout never
                                // corrupts Explorer's own handle table.
                                let fwd_h = (sh.alloc)(caller_ptr, p.abd_len as u32, self_pid);
                                let handle_fits = p.shared_handle_width == 8
                                    || (fwd_h.0 as usize) <= u32::MAX as usize;
                                let ret = if !fwd_h.0.is_null() && handle_fits {
                                    let mut remapped = raw.to_vec();
                                    let h_off = p.shared_handle_offset;
                                    if p.shared_handle_width == 4 {
                                        remapped[h_off..h_off + 4]
                                            .copy_from_slice(&(fwd_h.0 as usize as u32).to_le_bytes());
                                    } else {
                                        remapped[h_off..h_off + 8]
                                            .copy_from_slice(&(fwd_h.0 as usize as u64).to_le_bytes());
                                    }
                                    let pid_off = p.src_pid_offset;
                                    remapped[pid_off..pid_off + 4]
                                        .copy_from_slice(&self_pid.to_le_bytes());
                                    let fwd_cds = COPYDATASTRUCT {
                                        dwData: 0,
                                        cbData: remapped.len() as u32,
                                        lpData: remapped.as_mut_ptr() as *mut c_void,
                                    };
                                    let r = forward_copydata(real_tray, from_hwnd, &fwd_cds);
                                    let fwd_ptr = (sh.lock)(fwd_h, self_pid);
                                    if !fwd_ptr.is_null() {
                                        std::ptr::copy_nonoverlapping(
                                            fwd_ptr as *const u8,
                                            caller_slice.as_mut_ptr(),
                                            p.abd_len,
                                        );
                                        let _ = (sh.unlock)(fwd_ptr);
                                    }
                                    let _ = (sh.free)(fwd_h, self_pid);
                                    r
                                } else {
                                    if !fwd_h.0.is_null() {
                                        let _ = (sh.free)(fwd_h, self_pid);
                                    }
                                    forward_copydata(real_tray, from_hwnd, cds)
                                };
                                let _ = (sh.unlock)(caller_ptr);
                                ret
                            } else {
                                forward_copydata(real_tray, from_hwnd, cds)
                            }
                        }
                    } else {
                        forward_copydata(real_tray, from_hwnd, cds)
                    }
                } else {
                    forward_copydata(real_tray, from_hwnd, cds)
                }
            } else {
                forward_copydata(real_tray, from_hwnd, cds)
            };

            // Unified exit: hide Explorer's own taskbar HWNDs from ABM_GETAUTOHIDEBAR(EX)
            // for all valid layouts while immersive-hidden to prevent Windows Terminal bottom gap.
            if let Some(p) = parsed {
                if self.atomics.taskbar_hidden.load(Ordering::Acquire)
                    && (p.dw_message == ABM_GETAUTOHIDEBAR || p.dw_message == ABM_GETAUTOHIDEBAREX)
                    && res != 0
                    && (res as usize == real_tray.0 as usize
                        || crate::taskbar::_enum_explorer_taskbars()
                            .iter()
                            .any(|t| t.hwnd.0 as usize == res as usize))
                {
                    return 0;
                }
            }
            res
        }

        fn dispatch_icon_action(&self, id: &str, right_click: bool, sx: Option<i32>, sy: Option<i32>) -> bool {
            let Some(rec) = self.store.get(id) else {
                return false;
            };
            // Anti-self-loop: Electron's own tray icon must use popUpOwnTrayMenu() in the host.
            if rec.is_self || rec.hwnd == 0 || rec.callback_message == 0 {
                return false;
            }
            let target = HWND(rec.hwnd as usize as *mut c_void);
            if !unsafe { IsWindow(Some(target)).as_bool() } {
                return false;
            }
            let mut pt = POINT::default();
            if let (Some(x), Some(y)) = (sx, sy) {
                pt.x = x;
                pt.y = y;
            } else if let Some(r) = rec.reported_rect.or(self.fallback_rect) {
                pt.x = (r.left + r.right) / 2;
                pt.y = (r.top + r.bottom) / 2;
            } else {
                unsafe {
                    let _ = GetCursorPos(&mut pt);
                }
            }
            unsafe {
                let _ = AllowSetForegroundWindow(ASFW_ANY);
                let _ = SetForegroundWindow(target);
            }
            let msg = rec.callback_message;
            let wparam = if rec.version >= NOTIFYICON_VERSION_4 {
                WPARAM((pt.x as i16 as u16 as usize) | ((pt.y as i16 as u16 as usize) << 16))
            } else {
                WPARAM(rec.uid as usize)
            };
            let post = |m: u32, wp: WPARAM, lp: LPARAM| unsafe {
                let _ = PostMessageW(Some(target), m, wp, lp);
            };
            if right_click {
                if rec.version >= NOTIFYICON_VERSION_4 {
                    post(msg, wparam, LPARAM((WM_RBUTTONDOWN as usize | ((rec.uid as usize) << 16)) as isize));
                    post(msg, wparam, LPARAM((WM_RBUTTONUP as usize | ((rec.uid as usize) << 16)) as isize));
                    post(msg, wparam, LPARAM((WM_CONTEXTMENU_MSG as usize | ((rec.uid as usize) << 16)) as isize));
                } else {
                    post(msg, wparam, LPARAM(WM_RBUTTONDOWN as isize));
                    post(msg, wparam, LPARAM(WM_RBUTTONUP as isize));
                }
            } else if rec.version >= NOTIFYICON_VERSION_4 {
                post(msg, wparam, LPARAM((WM_LBUTTONDOWN as usize | ((rec.uid as usize) << 16)) as isize));
                post(msg, wparam, LPARAM((WM_LBUTTONUP as usize | ((rec.uid as usize) << 16)) as isize));
                post(msg, wparam, LPARAM((NIN_SELECT as usize | ((rec.uid as usize) << 16)) as isize));
            } else {
                post(msg, wparam, LPARAM(WM_LBUTTONDOWN as isize));
                post(msg, wparam, LPARAM(WM_LBUTTONUP as isize));
            }
            true
        }

        fn run_targeted_backfill(&mut self) {
            if self.taskbar_created_msg == 0 {
                return;
            }
            let (_, explorer_pid) = self.resolve_real_explorer();
            let self_pid = unsafe { GetCurrentProcessId() };
            struct EnumCtx {
                out: Vec<(HWND, u32)>,
            }
            unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> BOOL {
                let c = &mut *(lp.0 as *mut EnumCtx);
                let mut pid = 0u32;
                GetWindowThreadProcessId(h, Some(&mut pid));
                c.out.push((h, pid));
                true.into()
            }
            let mut ec = EnumCtx { out: Vec::new() };
            unsafe {
                let _ = EnumWindows(Some(cb), LPARAM(&mut ec as *mut EnumCtx as isize));
            }
            for (h, pid) in ec.out {
                if pid == 0 || pid == self_pid || pid == explorer_pid || pid == self.electron_pid {
                    continue;
                }
                if self.store.has_pid(pid) {
                    continue;
                }
                let entry = self.backfill_counts.entry(h.0 as usize).or_insert(0);
                if *entry >= MAX_BACKFILL_PER_HWND {
                    continue;
                }
                *entry += 1;
                unsafe {
                    let _ = PostMessageW(Some(h), self.taskbar_created_msg, WPARAM(0), LPARAM(0));
                    if self.taskbar_btn_created_msg != 0 {
                        let _ = PostMessageW(Some(h), self.taskbar_btn_created_msg, WPARAM(0), LPARAM(0));
                    }
                }
            }
        }

        fn tick(&mut self) {
            let now = unsafe { GetTickCount64() };
            if self.backfill_stage < BACKFILL_DELAYS_MS.len()
                && now.saturating_sub(self.started_tick) >= BACKFILL_DELAYS_MS[self.backfill_stage]
            {
                self.backfill_stage += 1;
                self.run_targeted_backfill();
            }
            if now.saturating_sub(self.last_prune_tick) >= 1500 {
                self.last_prune_tick = now;
                let before_dead = self.store.remove_dead_hwnds(|h| unsafe {
                    IsWindow(Some(HWND(h as usize as *mut c_void))).as_bool()
                });
                self.store.prune_flashing(now);
                if before_dead {
                    self.dirty = true;
                }
            }
            if self.dirty && now.saturating_sub(self.last_emit_tick) >= 50 {
                self.flush_snapshot();
            }
        }
    }

    unsafe extern "system" fn proxy_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let ptr = ACTIVE_TRAY_CTX.with(|c| c.get());
        if !ptr.is_null() {
            let ctx = &mut *ptr;
            if msg == WM_COPYDATA && lparam.0 != 0 {
                let cds = &*(lparam.0 as *const COPYDATASTRUCT);
                let from = HWND(wparam.0 as *mut c_void);
                let ret = match cds.dwData {
                    1 => ctx.handle_notify_icon_data(from, cds),
                    3 => ctx.handle_rect_query(from, cds),
                    0 => ctx.handle_appbar_copydata(from, cds),
                    _ => {
                        let (real_tray, _) = ctx.resolve_real_explorer();
                        if !real_tray.0.is_null() && real_tray != ctx.proxy_hwnd {
                            forward_copydata(real_tray, from, cds)
                        } else {
                            0
                        }
                    }
                };
                return LRESULT(ret);
            }
            if ctx.taskbar_created_msg != 0 && msg == ctx.taskbar_created_msg {
                ctx.install_taskband_proxy();
                return LRESULT(0);
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    unsafe extern "system" fn tasks_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        let ptr = ACTIVE_TRAY_CTX.with(|c| c.get());
        if !ptr.is_null() {
            let ctx = &mut *ptr;
            if msg >= WM_USER {
                let target_hwnd = wparam.0 as u64;
                match msg {
                    WM_TASKBAND_PROGRESS_VAL => {
                        ctx.store.upsert_progress(target_hwnd, 2, lparam.0 as u64, 100);
                        ctx.dirty = true;
                    }
                    WM_TASKBAND_PROGRESS_STATE => {
                        ctx.store.upsert_progress(target_hwnd, lparam.0 as u32, 0, 100);
                        ctx.dirty = true;
                    }
                    WM_TASKBAND_OVERLAY_ICON => {
                        ctx.store.upsert_badge(target_hwnd, lparam.0 != 0, String::new());
                        ctx.dirty = true;
                    }
                    _ => {}
                }
                if !ctx.real_tasks_hwnd.0.is_null() && ctx.real_tasks_hwnd != hwnd {
                    let _ = PostMessageW(Some(ctx.real_tasks_hwnd), msg, wparam, lparam);
                }
                return LRESULT(0);
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    unsafe extern "system" fn notify_child_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    pub struct TrayProxy {
        shared: Arc<SharedTrayState>,
        thread: Option<JoinHandle<()>>,
    }

    impl TrayProxy {
        pub fn start(
            electron_pid: u32,
            atomics: Arc<ShellTrayAtomics>,
            callbacks: Arc<dyn TrayProxyCallbacks>,
        ) -> Result<Self, String> {
            let wake_evt = unsafe { CreateEventW(None, false, false, None) }
                .map_err(|e| format!("CreateEventW tray-proxy: {e}"))?;
            let shared = Arc::new(SharedTrayState {
                cmds: Mutex::new(VecDeque::new()),
                wake_evt,
                snapshot: Mutex::new((Vec::new(), Vec::new(), Vec::new())),
            });
            let shared_bg = Arc::clone(&shared);
            let thread = thread::Builder::new()
                .name("tray-proxy".into())
                .spawn(move || unsafe {
                    let hinst = GetModuleHandleW(None).unwrap_or_default();
                    let _ = RegisterClassW(&WNDCLASSW {
                        lpfnWndProc: Some(proxy_wnd_proc),
                        hInstance: hinst.into(),
                        lpszClassName: PROXY_CLASS,
                        ..Default::default()
                    });
                    let _ = RegisterClassW(&WNDCLASSW {
                        lpfnWndProc: Some(notify_child_wnd_proc),
                        hInstance: hinst.into(),
                        lpszClassName: NOTIFY_CHILD_CLASS,
                        ..Default::default()
                    });
                    let _ = RegisterClassW(&WNDCLASSW {
                        lpfnWndProc: Some(tasks_wnd_proc),
                        hInstance: hinst.into(),
                        lpszClassName: TASKS_CLASS,
                        ..Default::default()
                    });
                    let taskbar_created_msg = RegisterWindowMessageW(w!("TaskbarCreated"));
                    let taskbar_btn_created_msg = RegisterWindowMessageW(w!("TaskbarButtonCreated"));

                    let proxy_hwnd = match CreateWindowExW(
                        WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE,
                        PROXY_CLASS,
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
                    ) {
                        Ok(h) => h,
                        Err(_) => return,
                    };
                    let _notify_child = CreateWindowExW(
                        Default::default(),
                        NOTIFY_CHILD_CLASS,
                        w!(""),
                        WS_CHILD,
                        0,
                        0,
                        0,
                        0,
                        Some(proxy_hwnd),
                        None,
                        Some(hinst.into()),
                        None,
                    )
                    .ok();
                    let tasks_hwnd = CreateWindowExW(
                        WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                        TASKS_CLASS,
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
                    .unwrap_or_default();

                    allow_tray_messages(proxy_hwnd, taskbar_created_msg, taskbar_btn_created_msg);
                    if !tasks_hwnd.0.is_null() {
                        allow_tray_messages(tasks_hwnd, taskbar_created_msg, taskbar_btn_created_msg);
                    }

                    let now = GetTickCount64();
                    let mut ctx = TrayThreadCtx {
                        atomics,
                        callbacks,
                        shared: Arc::clone(&shared_bg),
                        store: TrayIconStore::new(electron_pid),
                        exe_cache: HashMap::new(),
                        fallback_rect: None,
                        proxy_hwnd,
                        tasks_hwnd,
                        real_tasks_hwnd: HWND(std::ptr::null_mut()),
                        taskbar_created_msg,
                        taskbar_btn_created_msg,
                        dirty: false,
                        last_emit_tick: now,
                        last_prune_tick: now,
                        started_tick: now,
                        backfill_stage: 0,
                        backfill_counts: HashMap::new(),
                        electron_pid,
                    };
                    ACTIVE_TRAY_CTX.with(|c| c.set(&mut ctx as *mut TrayThreadCtx));
                    ctx.install_taskband_proxy();

                    // Broadcast once on startup so live tray apps register with our proxy.
                    if taskbar_created_msg != 0 {
                        let _ = SendNotifyMessageW(HWND_BROADCAST, taskbar_created_msg, WPARAM(0), LPARAM(0));
                    }
                    if taskbar_btn_created_msg != 0 {
                        let _ = SendNotifyMessageW(HWND_BROADCAST, taskbar_btn_created_msg, WPARAM(0), LPARAM(0));
                    }

                    let mut running = true;
                    while running {
                        let handles = [ctx.shared.wake_evt];
                        let timeout_ms = if ctx.dirty { 50 } else { 500 };
                        let _ = MsgWaitForMultipleObjectsEx(
                            Some(&handles),
                            timeout_ms,
                            QS_ALLINPUT,
                            MWMO_INPUTAVAILABLE,
                        );
                        let mut msg = MSG::default();
                        while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                        loop {
                            let cmd = ctx.shared.cmds.lock().ok().and_then(|mut q| q.pop_front());
                            let Some(cmd) = cmd else { break };
                            match cmd {
                                TrayCmd::Invoke { id, screen_x, screen_y, reply } => {
                                    let _ = reply.send(ctx.dispatch_icon_action(&id, false, screen_x, screen_y));
                                }
                                TrayCmd::ContextMenu { id, screen_x, screen_y, reply } => {
                                    let _ = reply.send(ctx.dispatch_icon_action(&id, true, screen_x, screen_y));
                                }
                                TrayCmd::ReportRects { rects, fallback_rect } => {
                                    if fallback_rect.is_some() {
                                        ctx.fallback_rect = fallback_rect;
                                    }
                                    for r in rects {
                                        ctx.store.set_reported_rect(&r.id, r.rect_px);
                                    }
                                }
                                TrayCmd::GetSnapshot { reply } => {
                                    let _ = reply.send(ctx.snapshot_values());
                                }
                                TrayCmd::Stop => {
                                    running = false;
                                    break;
                                }
                            }
                        }
                        if running {
                            ctx.tick();
                        }
                    }

                    restore_taskband_prop();
                    ACTIVE_TRAY_CTX.with(|c| c.set(std::ptr::null_mut()));
                    if !tasks_hwnd.0.is_null() {
                        let _ = DestroyWindow(tasks_hwnd);
                    }
                    let _ = DestroyWindow(proxy_hwnd);
                    let _ = size_of::<COPYDATASTRUCT>();
                })
                .map_err(|e| format!("spawn tray-proxy: {e}"))?;

            Ok(Self {
                shared,
                thread: Some(thread),
            })
        }

        fn send_cmd(&self, cmd: TrayCmd) {
            if let Ok(mut q) = self.shared.cmds.lock() {
                q.push_back(cmd);
            }
            unsafe {
                let _ = SetEvent(self.shared.wake_evt);
            }
        }

        pub fn snapshot(&self) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
            self.shared
                .snapshot
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default()
        }

        pub fn invoke_async(
            &self,
            id: String,
            screen_x: Option<i32>,
            screen_y: Option<i32>,
        ) -> tokio::sync::oneshot::Receiver<bool> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(TrayCmd::Invoke { id, screen_x, screen_y, reply: tx });
            rx
        }

        pub fn context_menu_async(
            &self,
            id: String,
            screen_x: Option<i32>,
            screen_y: Option<i32>,
        ) -> tokio::sync::oneshot::Receiver<bool> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(TrayCmd::ContextMenu { id, screen_x, screen_y, reply: tx });
            rx
        }

        pub fn report_rects(&self, rects: Vec<TrayRectReport>, fallback_rect: Option<RectPx>) {
            self.send_cmd(TrayCmd::ReportRects { rects, fallback_rect });
        }

        pub fn get_snapshot_async(
            &self,
        ) -> tokio::sync::oneshot::Receiver<(Vec<Value>, Vec<Value>, Vec<Value>)> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            self.send_cmd(TrayCmd::GetSnapshot { reply: tx });
            rx
        }

        pub fn stop(&mut self) {
            if let Some(h) = self.thread.take() {
                self.send_cmd(TrayCmd::Stop);
                let _ = h.join();
            }
            restore_taskband_prop();
        }
    }

    impl Drop for TrayProxy {
        fn drop(&mut self) {
            self.stop();
            unsafe {
                let _ = CloseHandle(self.shared.wake_evt);
            }
        }
    }
}

#[cfg(windows)]
pub use imp::{restore_taskband_prop, TrayProxy};

#[cfg(not(windows))]
pub fn restore_taskband_prop() {}

#[cfg(not(windows))]
pub struct TrayProxy;

#[cfg(not(windows))]
impl TrayProxy {
    pub fn start(
        _electron_pid: u32,
        _atomics: Arc<crate::taskbar::ShellTrayAtomics>,
        _callbacks: Arc<dyn TrayProxyCallbacks>,
    ) -> Result<Self, String> {
        Ok(Self)
    }
    pub fn snapshot(&self) -> (Vec<Value>, Vec<Value>, Vec<Value>) {
        (Vec::new(), Vec::new(), Vec::new())
    }
    pub fn invoke_async(
        &self,
        _id: String,
        _screen_x: Option<i32>,
        _screen_y: Option<i32>,
    ) -> tokio::sync::oneshot::Receiver<bool> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(false);
        rx
    }
    pub fn context_menu_async(
        &self,
        _id: String,
        _screen_x: Option<i32>,
        _screen_y: Option<i32>,
    ) -> tokio::sync::oneshot::Receiver<bool> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(false);
        rx
    }
    pub fn report_rects(&self, _rects: Vec<TrayRectReport>, _fallback_rect: Option<RectPx>) {}
    pub fn get_snapshot_async(
        &self,
    ) -> tokio::sync::oneshot::Receiver<(Vec<Value>, Vec<Value>, Vec<Value>)> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = tx.send((Vec::new(), Vec::new(), Vec::new()));
        rx
    }
    pub fn stop(&mut self) {}
}
