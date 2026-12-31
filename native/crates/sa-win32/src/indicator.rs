//! Optional Band 18 volume/brightness OSD indicator controller (`docs/19` §6.3(4)).
//! Dynamically resolves `user32!GetWindowBand` and transparently suppresses Band 18 OSD windows
//! only within a 150ms trigger window; non-media indicators (e.g. airplane mode) are restored.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

pub const OSD_TRIGGER_WINDOW_MS: u64 = 150;
pub const OSD_Z_BAND_ABOVE_LOCK: u32 = 18;

pub fn should_suppress_osd(now_ms: u64, last_trigger_ms: u64, window_ms: u64) -> bool {
    last_trigger_ms != 0 && now_ms >= last_trigger_ms && now_ms.saturating_sub(last_trigger_ms) <= window_ms
}

pub struct OsdIndicatorController {
    enabled: AtomicBool,
    last_media_trigger_ms: AtomicU64,
    hidden_hwnds: Mutex<HashSet<usize>>,
}

impl Default for OsdIndicatorController {
    fn default() -> Self {
        Self::new(false)
    }
}

impl OsdIndicatorController {
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled: AtomicBool::new(enabled),
            last_media_trigger_ms: AtomicU64::new(0),
            hidden_hwnds: Mutex::new(HashSet::new()),
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub fn restore_tracked(&self) {
        #[cfg(windows)]
        {
            let tracked: Vec<usize> = self
                .hidden_hwnds
                .lock()
                .map(|mut g| g.drain().collect())
                .unwrap_or_default();
            for raw in tracked {
                if raw != 0 {
                    restore_single_osd_window(windows::Win32::Foundation::HWND(
                        raw as *mut std::ffi::c_void,
                    ));
                }
            }
        }
        restore_all_osd_indicators();
    }

    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Release);
        if !enabled {
            self.restore_tracked();
        }
    }

    pub fn note_media_key_or_change(&self) {
        #[cfg(windows)]
        let now = unsafe { windows::Win32::System::SystemInformation::GetTickCount64() };
        #[cfg(not(windows))]
        let now = 0u64;
        self.last_media_trigger_ms.store(now, Ordering::Release);
    }

    #[cfg(windows)]
    pub fn on_window_event(&self, hwnd: windows::Win32::Foundation::HWND) {
        if !self.is_enabled() || hwnd.0.is_null() {
            return;
        }
        let Some(band) = get_window_band(hwnd) else {
            return;
        };
        if band != OSD_Z_BAND_ABOVE_LOCK {
            return;
        }
        let now = unsafe { windows::Win32::System::SystemInformation::GetTickCount64() };
        let last = self.last_media_trigger_ms.load(Ordering::Acquire);
        if should_suppress_osd(now, last, OSD_TRIGGER_WINDOW_MS) {
            if let Ok(mut g) = self.hidden_hwnds.lock() {
                g.insert(hwnd.0 as usize);
            }
            hide_osd_window(hwnd);
        } else {
            if let Ok(mut g) = self.hidden_hwnds.lock() {
                g.remove(&(hwnd.0 as usize));
            }
            restore_single_osd_window(hwnd);
        }
    }
}

impl Drop for OsdIndicatorController {
    fn drop(&mut self) {
        self.restore_tracked();
    }
}

#[cfg(windows)]
mod win_imp {
    use std::ffi::c_void;
    use std::sync::OnceLock;
    use windows::core::{s, w, BOOL, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HANDLE, HWND, LPARAM};
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, FindWindowExW, GetPropW, GetWindowLongPtrW, RemovePropW,
        SetLayeredWindowAttributes, SetPropW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE,
        LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        WS_EX_LAYERED, WS_EX_TRANSPARENT,
    };

    const OSD_HIDDEN_PROP: PCWSTR = w!("Superagent.OsdHidden");
    const SENTINEL_PRESENT: usize = 1;
    const SENTINEL_ORIG_LAYERED: usize = 2;
    const SENTINEL_ORIG_TRANSPARENT: usize = 4;

    type GetWindowBandFn = unsafe extern "system" fn(HWND, *mut u32) -> BOOL;

    fn resolve_get_window_band() -> Option<GetWindowBandFn> {
        static FN_PTR: OnceLock<Option<GetWindowBandFn>> = OnceLock::new();
        *FN_PTR.get_or_init(|| unsafe {
            let hmod = GetModuleHandleW(w!("user32.dll")).ok()?;
            let proc = GetProcAddress(hmod, s!("GetWindowBand"))?;
            Some(std::mem::transmute::<unsafe extern "system" fn() -> isize, GetWindowBandFn>(proc))
        })
    }

    pub fn get_window_band(hwnd: HWND) -> Option<u32> {
        let f = resolve_get_window_band()?;
        let mut band = 0u32;
        if unsafe { f(hwnd, &mut band) }.as_bool() {
            Some(band)
        } else {
            None
        }
    }

    pub fn hide_osd_window(hwnd: HWND) {
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
            let prop = GetPropW(hwnd, OSD_HIDDEN_PROP).0 as usize;
            if (prop & SENTINEL_PRESENT) == 0 {
                let mask = SENTINEL_PRESENT
                    | if (ex & WS_EX_LAYERED.0 as usize) != 0 { SENTINEL_ORIG_LAYERED } else { 0 }
                    | if (ex & WS_EX_TRANSPARENT.0 as usize) != 0 { SENTINEL_ORIG_TRANSPARENT } else { 0 };
                let _ = SetPropW(hwnd, OSD_HIDDEN_PROP, Some(HANDLE(mask as *mut c_void)));
            }
            let target = ex | WS_EX_LAYERED.0 as usize | WS_EX_TRANSPARENT.0 as usize;
            if target != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, target as isize);
            }
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 0, LWA_ALPHA);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    pub fn restore_single_osd_window(hwnd: HWND) {
        unsafe {
            let prop = GetPropW(hwnd, OSD_HIDDEN_PROP).0 as usize;
            if (prop & SENTINEL_PRESENT) == 0 {
                return;
            }
            let orig_layered = (prop & SENTINEL_ORIG_LAYERED) != 0;
            let orig_transparent = (prop & SENTINEL_ORIG_TRANSPARENT) != 0;
            let mut ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            if !orig_transparent {
                ex &= !(WS_EX_TRANSPARENT.0 as usize);
            }
            if !orig_layered {
                ex &= !(WS_EX_LAYERED.0 as usize);
            }
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex as isize);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
            let _ = RemovePropW(hwnd, OSD_HIDDEN_PROP);
        }
    }

    pub fn restore_all_osd_indicators() {
        unsafe extern "system" fn cb(hwnd: HWND, _lp: LPARAM) -> BOOL {
            if (GetPropW(hwnd, OSD_HIDDEN_PROP).0 as usize & SENTINEL_PRESENT) != 0 {
                restore_single_osd_window(hwnd);
            }
            true.into()
        }
        unsafe {
            let _ = EnumWindows(Some(cb), LPARAM(0));
            // Supplemental high Z-band scan for Band 18 OSD hosts that EnumWindows can miss.
            for cls in [w!("NativeHWNDHost"), w!("XamlExplorerHostIslandWindow")] {
                let mut prev: Option<HWND> = None;
                for _ in 0..128 {
                    let Ok(found) = FindWindowExW(None, prev, cls, None) else {
                        break;
                    };
                    if found.0.is_null() {
                        break;
                    }
                    if (GetPropW(found, OSD_HIDDEN_PROP).0 as usize & SENTINEL_PRESENT) != 0 {
                        restore_single_osd_window(found);
                    }
                    prev = Some(found);
                }
            }
        }
    }
}

#[cfg(windows)]
use win_imp::{get_window_band, hide_osd_window, restore_single_osd_window};

#[cfg(windows)]
pub use win_imp::restore_all_osd_indicators;

#[cfg(not(windows))]
pub fn restore_all_osd_indicators() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suppresses_osd_only_within_trigger_window() {
        assert!(!should_suppress_osd(1000, 0, OSD_TRIGGER_WINDOW_MS));
        assert!(should_suppress_osd(1000, 1000, OSD_TRIGGER_WINDOW_MS));
        assert!(should_suppress_osd(1150, 1000, OSD_TRIGGER_WINDOW_MS));
        assert!(!should_suppress_osd(1151, 1000, OSD_TRIGGER_WINDOW_MS));
        assert!(!should_suppress_osd(999, 1000, OSD_TRIGGER_WINDOW_MS));
    }
}
