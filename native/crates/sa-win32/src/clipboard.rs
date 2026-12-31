use sa_core::clipboard_filter::ClipboardHistoryItem;
use std::sync::Arc;

pub trait ClipboardHistoryCallbacks: Send + Sync {
    fn on_clipboard_entry(&self, item: ClipboardHistoryItem);
}

#[cfg(windows)]
mod imp {
    use super::*;
    use sa_core::clipboard_filter::{
        evaluate_clipboard_exclusion, ClipboardFilterDecision, ClipboardFormatSnapshot,
        ClipboardHistoryRing, CF_CAN_INCLUDE_IN_HISTORY,
    };
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
    use std::sync::{Condvar, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use windows::core::w;
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::Foundation::{HLOCAL, HWND, LocalFree, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::DataExchange::{
        AddClipboardFormatListener, CloseClipboard, EnumClipboardFormats, GetClipboardData,
        GetClipboardFormatNameW, OpenClipboard, RemoveClipboardFormatListener,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        PostMessageW, PostQuitMessage, RegisterClassW, TranslateMessage, HWND_MESSAGE, MSG,
        WINDOW_EX_STYLE, WM_CLIPBOARDUPDATE, WM_CLOSE, WM_DESTROY, WNDCLASSW, WS_OVERLAPPED,
    };

    const CF_UNICODETEXT: u32 = 13;
    const MAX_CLIP_TEXT_BYTES: usize = 64 * 1024;
    const DPAPI_ENTROPY: &[u8] = b"superagent-clipboard-v1";
    const HISTORY_FILE_NAME: &str = "clipboard-history.dpapi.bin";

    struct LocalFreeGuard(*mut u8);
    impl Drop for LocalFreeGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = LocalFree(Some(HLOCAL(self.0 as *mut c_void)));
                }
            }
        }
    }

    struct CoUninitGuard(bool);
    impl Drop for CoUninitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct ClipboardGuard;
    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseClipboard();
            }
        }
    }

    pub fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let mut in_buf = plain.to_vec();
        let mut entropy_buf = DPAPI_ENTROPY.to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: in_buf.len() as u32,
            pbData: if in_buf.is_empty() { std::ptr::null_mut() } else { in_buf.as_mut_ptr() },
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: entropy_buf.len() as u32,
            pbData: entropy_buf.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptProtectData(
                &in_blob,
                w!("superagent-clipboard-history"),
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
            .map_err(|e| format!("CryptProtectData failed: {e}"))?;
        }
        let _guard = LocalFreeGuard(out_blob.pbData);
        if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            return Ok(Vec::new());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        Ok(slice.to_vec())
    }

    pub fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
        if cipher.is_empty() {
            return Ok(Vec::new());
        }
        let mut in_buf = cipher.to_vec();
        let mut entropy_buf = DPAPI_ENTROPY.to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: in_buf.len() as u32,
            pbData: in_buf.as_mut_ptr(),
        };
        let entropy_blob = CRYPT_INTEGER_BLOB {
            cbData: entropy_buf.len() as u32,
            pbData: entropy_buf.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB::default();
        unsafe {
            CryptUnprotectData(
                &in_blob,
                None,
                Some(&entropy_blob),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
            .map_err(|e| format!("CryptUnprotectData failed: {e}"))?;
        }
        let _guard = LocalFreeGuard(out_blob.pbData);
        if out_blob.pbData.is_null() || out_blob.cbData == 0 {
            return Ok(Vec::new());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        Ok(slice.to_vec())
    }

    pub fn ocr_image_bytes(bytes: &[u8]) -> Result<String, String> {
        if bytes.is_empty() {
            return Err("empty_image".to_string());
        }
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _co = CoUninitGuard(hr.is_ok());

        let engine = OcrEngine::TryCreateFromUserProfileLanguages()
            .map_err(|e| format!("ocr_engine_unavailable: {e}"))?;
        let stream = InMemoryRandomAccessStream::new()
            .map_err(|e| format!("ocr_stream_error: {e}"))?;
        let writer = DataWriter::CreateDataWriter(&stream)
            .map_err(|e| format!("ocr_writer_error: {e}"))?;
        writer
            .WriteBytes(bytes)
            .map_err(|e| format!("ocr_write_error: {e}"))?;
        writer
            .StoreAsync()
            .and_then(|o| o.join())
            .map_err(|e| format!("ocr_store_error: {e}"))?;
        writer
            .FlushAsync()
            .and_then(|o| o.join())
            .map_err(|e| format!("ocr_flush_error: {e}"))?;
        let _ = writer.DetachStream();
        let _ = writer.Close();
        stream.Seek(0).map_err(|e| format!("ocr_seek_error: {e}"))?;

        let decoder = BitmapDecoder::CreateAsync(&stream)
            .and_then(|o| o.join())
            .map_err(|e| format!("ocr_decode_error: {e}"))?;
        let bitmap = decoder
            .GetSoftwareBitmapAsync()
            .and_then(|o| o.join())
            .map_err(|e| format!("ocr_bitmap_error: {e}"))?;
        let result = engine
            .RecognizeAsync(&bitmap)
            .and_then(|o| o.join())
            .map_err(|e| format!("ocr_recognize_error: {e}"))?;
        result
            .Text()
            .map(|s| s.to_string())
            .map_err(|e| format!("ocr_text_error: {e}"))
    }

    fn load_ring(path: &PathBuf) -> ClipboardHistoryRing {
        let Ok(cipher) = std::fs::read(path) else {
            return ClipboardHistoryRing::new(100);
        };
        let Ok(plain) = dpapi_unprotect(&cipher) else {
            return ClipboardHistoryRing::new(100);
        };
        let items: Vec<ClipboardHistoryItem> =
            serde_json::from_slice(&plain).unwrap_or_default();
        ClipboardHistoryRing::from_items(100, items)
    }

    fn save_ring(path: &PathBuf, ring: &ClipboardHistoryRing) {
        let Ok(plain) = serde_json::to_vec(ring.all_items()) else {
            return;
        };
        let Ok(cipher) = dpapi_protect(&plain) else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("dpapi.tmp");
        if std::fs::write(&tmp, cipher).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }

    struct ListenerContext {
        ring: Arc<Mutex<ClipboardHistoryRing>>,
        history_path: PathBuf,
        callbacks: Arc<dyn ClipboardHistoryCallbacks>,
    }

    static ACTIVE_CTX: Mutex<Option<Arc<ListenerContext>>> = Mutex::new(None);

    struct GlobalLockGuard(windows::Win32::Foundation::HGLOBAL);
    impl Drop for GlobalLockGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = GlobalUnlock(self.0);
            }
        }
    }

    fn read_clipboard_if_allowed() -> Option<String> {
        let mut opened = false;
        for attempt in 0..3 {
            if unsafe { OpenClipboard(None) }.is_ok() {
                opened = true;
                break;
            }
            if attempt < 2 {
                thread::sleep(Duration::from_millis(15));
            }
        }
        if !opened {
            return None;
        }
        let _guard = ClipboardGuard;

        let mut present_formats = Vec::new();
        let mut can_include_in_history: Option<u32> = None;
        let mut fmt = 0u32;
        loop {
            fmt = unsafe { EnumClipboardFormats(fmt) };
            if fmt == 0 {
                break;
            }
            let mut name_buf = [0u16; 128];
            let len = unsafe { GetClipboardFormatNameW(fmt, &mut name_buf) };
            if len > 0 {
                let name = String::from_utf16_lossy(&name_buf[..len as usize]);
                if name.eq_ignore_ascii_case(CF_CAN_INCLUDE_IN_HISTORY) {
                    // Fail-closed: if unreadable or < 4 bytes, treat as 0 (excluded).
                    let val = unsafe {
                        GetClipboardData(fmt).ok().and_then(|h| {
                            let hg = windows::Win32::Foundation::HGLOBAL(h.0);
                            let sz = GlobalSize(hg);
                            if sz < 4 {
                                return None;
                            }
                            let ptr = GlobalLock(hg);
                            if ptr.is_null() {
                                return None;
                            }
                            let _lock = GlobalLockGuard(hg);
                            Some(std::ptr::read_unaligned(ptr as *const u32))
                        })
                    };
                    can_include_in_history = Some(val.unwrap_or(0));
                }
                present_formats.push(name);
            }
        }

        let snapshot = ClipboardFormatSnapshot {
            present_formats,
            can_include_in_history,
        };
        // Pre-check format exclusions before allocating/reading text content.
        if matches!(
            evaluate_clipboard_exclusion(&snapshot, None),
            ClipboardFilterDecision::Block(_)
        ) {
            return None;
        }

        let h_text = unsafe { GetClipboardData(CF_UNICODETEXT) }.ok()?;
        let hg = windows::Win32::Foundation::HGLOBAL(h_text.0);
        let size = unsafe { GlobalSize(hg) };
        if size < 2 {
            return None;
        }
        let ptr = unsafe { GlobalLock(hg) };
        if ptr.is_null() {
            return None;
        }
        let _lock = GlobalLockGuard(hg);
        let byte_len = size.min(MAX_CLIP_TEXT_BYTES);
        let units_len = byte_len / 2;
        let units = unsafe { std::slice::from_raw_parts(ptr as *const u16, units_len) };
        let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
        let text = String::from_utf16_lossy(&units[..end]);

        if matches!(
            evaluate_clipboard_exclusion(&snapshot, Some(&text)),
            ClipboardFilterDecision::Block(_)
        ) {
            return None;
        }
        if text.trim().is_empty() {
            None
        } else {
            Some(text)
        }
    }

    unsafe extern "system" fn clip_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CLIPBOARDUPDATE => {
                if let Some(text) = read_clipboard_if_allowed() {
                    let ctx_opt = ACTIVE_CTX.lock().ok().and_then(|g| g.clone());
                    if let Some(ctx) = ctx_opt {
                        let now_ms = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0);
                        let pushed = ctx
                            .ring
                            .lock()
                            .ok()
                            .and_then(|mut r| {
                                let item = r.push_text(&text, now_ms)?;
                                save_ring(&ctx.history_path, &r);
                                Some(item)
                            });
                        if let Some(item) = pushed {
                            ctx.callbacks.on_clipboard_entry(item);
                        }
                    }
                }
                LRESULT(0)
            }
            WM_CLOSE => {
                let _ = RemoveClipboardFormatListener(hwnd);
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    struct ReadyGuard(Arc<(Mutex<bool>, Condvar)>);
    impl Drop for ReadyGuard {
        fn drop(&mut self) {
            if let Ok(mut ready) = self.0.0.lock() {
                *ready = true;
                self.0.1.notify_all();
            }
        }
    }

    pub struct ClipboardHistoryController {
        callbacks: Arc<dyn ClipboardHistoryCallbacks>,
        history_path: PathBuf,
        ring: Arc<Mutex<ClipboardHistoryRing>>,
        enabled: Arc<AtomicBool>,
        hwnd: Arc<AtomicIsize>,
        thread: Mutex<Option<JoinHandle<()>>>,
    }

    impl ClipboardHistoryController {
        pub fn new(userdata_dir: &str, callbacks: Arc<dyn ClipboardHistoryCallbacks>) -> Self {
            Self {
                callbacks,
                history_path: PathBuf::from(userdata_dir).join(HISTORY_FILE_NAME),
                ring: Arc::new(Mutex::new(ClipboardHistoryRing::new(100))),
                enabled: Arc::new(AtomicBool::new(false)),
                hwnd: Arc::new(AtomicIsize::new(0)),
                thread: Mutex::new(None),
            }
        }

        pub fn is_enabled(&self) -> bool {
            self.enabled.load(Ordering::Acquire)
        }

        pub fn set_enabled(&self, enabled: bool) {
            if enabled {
                if self.enabled.swap(true, Ordering::AcqRel) {
                    return;
                }
                let loaded = load_ring(&self.history_path);
                if let Ok(mut g) = self.ring.lock() {
                    *g = loaded;
                }
                if let Ok(mut active) = ACTIVE_CTX.lock() {
                    *active = Some(Arc::new(ListenerContext {
                        ring: Arc::clone(&self.ring),
                        history_path: self.history_path.clone(),
                        callbacks: Arc::clone(&self.callbacks),
                    }));
                }
                let hwnd_slot = Arc::clone(&self.hwnd);
                let enabled_flag = Arc::clone(&self.enabled);
                let ready = Arc::new((Mutex::new(false), Condvar::new()));
                let ready_worker = Arc::clone(&ready);
                let spawned = thread::Builder::new()
                    .name("winrt-clipboard".into())
                    .spawn(move || unsafe {
                        let ready_guard = ReadyGuard(ready_worker);
                        let class_name = w!("SuperagentClipListener");
                        let hinst = GetModuleHandleW(None).unwrap_or_default();
                        let wc = WNDCLASSW {
                            lpfnWndProc: Some(clip_wnd_proc),
                            hInstance: hinst.into(),
                            lpszClassName: class_name,
                            ..Default::default()
                        };
                        let _ = RegisterClassW(&wc);
                        let Ok(hwnd) = CreateWindowExW(
                            WINDOW_EX_STYLE::default(),
                            class_name,
                            w!(""),
                            WS_OVERLAPPED,
                            0,
                            0,
                            0,
                            0,
                            Some(HWND_MESSAGE),
                            None,
                            Some(hinst.into()),
                            None,
                        ) else {
                            return;
                        };
                        hwnd_slot.store(hwnd.0 as isize, Ordering::Release);
                        let _ = AddClipboardFormatListener(hwnd);
                        drop(ready_guard);
                        if !enabled_flag.load(Ordering::Acquire) {
                            let _ = RemoveClipboardFormatListener(hwnd);
                            let _ = DestroyWindow(hwnd);
                            hwnd_slot.store(0, Ordering::Release);
                            return;
                        }
                        let mut msg = MSG::default();
                        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                            let _ = TranslateMessage(&msg);
                            DispatchMessageW(&msg);
                        }
                        hwnd_slot.store(0, Ordering::Release);
                    })
                    .ok();
                if let Some(handle) = spawned {
                    if let Ok(mut t) = self.thread.lock() {
                        *t = Some(handle);
                    }
                    if let Ok(lock) = ready.0.lock() {
                        let _ = ready
                            .1
                            .wait_timeout_while(lock, Duration::from_millis(500), |r| !*r);
                    }
                    if self.hwnd.load(Ordering::Acquire) == 0 {
                        self.enabled.store(false, Ordering::Release);
                        if let Ok(mut t) = self.thread.lock() {
                            if let Some(dead) = t.take() {
                                let _ = dead.join();
                            }
                        }
                        if let Ok(mut active) = ACTIVE_CTX.lock() {
                            *active = None;
                        }
                    }
                } else {
                    self.enabled.store(false, Ordering::Release);
                    if let Ok(mut active) = ACTIVE_CTX.lock() {
                        *active = None;
                    }
                }
            } else {
                self.stop();
            }
        }

        pub fn list(&self, limit: usize) -> Vec<ClipboardHistoryItem> {
            self.ring.lock().map(|r| r.list(limit)).unwrap_or_default()
        }

        pub fn delete(&self, id: &str) -> bool {
            let Ok(mut r) = self.ring.lock() else {
                return false;
            };
            let removed = r.delete(id);
            if removed {
                save_ring(&self.history_path, &r);
            }
            removed
        }

        pub fn clear(&self) {
            if let Ok(mut r) = self.ring.lock() {
                r.clear();
                let _ = std::fs::remove_file(&self.history_path);
            }
        }

        pub fn stop(&self) {
            self.enabled.store(false, Ordering::Release);
            let h = self.hwnd.swap(0, Ordering::AcqRel);
            if h != 0 {
                unsafe {
                    let _ = PostMessageW(Some(HWND(h as *mut c_void)), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
            }
            if let Ok(mut t) = self.thread.lock() {
                if let Some(handle) = t.take() {
                    let _ = handle.join();
                }
            }
            if let Ok(mut active) = ACTIVE_CTX.lock() {
                *active = None;
            }
        }
    }

    impl Drop for ClipboardHistoryController {
        fn drop(&mut self) {
            self.stop();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn dpapi_roundtrip_in_memory() {
            let secret = b"superagent-phase-d-dpapi-roundtrip-check";
            let cipher = dpapi_protect(secret).expect("dpapi protect");
            assert_ne!(cipher.as_slice(), secret);
            let plain = dpapi_unprotect(&cipher).expect("dpapi unprotect");
            assert_eq!(plain.as_slice(), secret);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    use sa_core::clipboard_filter::ClipboardHistoryRing;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    pub struct ClipboardHistoryController {
        enabled: AtomicBool,
        ring: Mutex<ClipboardHistoryRing>,
    }
    impl ClipboardHistoryController {
        pub fn new(_userdata_dir: &str, _callbacks: Arc<dyn ClipboardHistoryCallbacks>) -> Self {
            Self {
                enabled: AtomicBool::new(false),
                ring: Mutex::new(ClipboardHistoryRing::new(100)),
            }
        }
        pub fn is_enabled(&self) -> bool { self.enabled.load(Ordering::Acquire) }
        pub fn set_enabled(&self, enabled: bool) { self.enabled.store(enabled, Ordering::Release); }
        pub fn list(&self, limit: usize) -> Vec<ClipboardHistoryItem> {
            self.ring.lock().map(|r| r.list(limit)).unwrap_or_default()
        }
        pub fn delete(&self, id: &str) -> bool {
            self.ring.lock().map(|mut r| r.delete(id)).unwrap_or(false)
        }
        pub fn clear(&self) {
            if let Ok(mut r) = self.ring.lock() { r.clear(); }
        }
        pub fn stop(&self) { self.enabled.store(false, Ordering::Release); }
    }
    pub fn dpapi_protect(_plain: &[u8]) -> Result<Vec<u8>, String> {
        Err("unsupported_platform".to_string())
    }
    pub fn dpapi_unprotect(_cipher: &[u8]) -> Result<Vec<u8>, String> {
        Err("unsupported_platform".to_string())
    }
    pub fn ocr_image_bytes(_bytes: &[u8]) -> Result<String, String> {
        Err("unsupported_platform".to_string())
    }
}

pub use imp::{dpapi_protect, dpapi_unprotect, ocr_image_bytes, ClipboardHistoryController};
