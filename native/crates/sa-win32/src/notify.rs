use sa_core::notify_xml::WindowsToastRecord;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SysNotifySnapshot {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub degraded_reason: Option<String>,
    pub items: Vec<WindowsToastRecord>,
}

pub trait SysNotifyCallbacks: Send + Sync {
    fn on_sys_notify_snapshot(&self, snapshot: SysNotifySnapshot);
}

#[cfg(windows)]
mod imp {
    use super::*;
    use sa_core::notify_xml::{
        decode_toast_payload_bytes, filetime_100ns_to_unix_ms, filter_active_toasts,
        parse_toast_xml,
    };
    use std::collections::HashMap;
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use windows::core::{w, GUID, HSTRING, PCWSTR};
    use windows::UI::Notifications::Management::{
        UserNotificationListener, UserNotificationListenerAccessStatus,
    };
    use windows::Win32::Foundation::{
        CloseHandle, GENERIC_READ, HANDLE, HMODULE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FindCloseChangeNotification, FindFirstChangeNotificationW,
        FindNextChangeNotification, GetFileSizeEx, ReadFile, FILE_ATTRIBUTE_NORMAL,
        FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Com::{
        CLSIDFromString, CoAllowSetForegroundWindow, CoCreateInstance, CoInitializeEx,
        CoUninitialize, CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER,
        KEY_READ, REG_SZ, REG_VALUE_TYPE,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, SetEvent, WaitForMultipleObjects, WaitForSingleObject, INFINITE,
    };
    use windows::Win32::UI::Notifications::INotificationActivationCallback;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    const SQLITE_OK: c_int = 0;
    const SQLITE_ROW: c_int = 100;
    const SQLITE_OPEN_READONLY: c_int = 0x0000_0001;
    const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
    const MAX_SNAPSHOT_FILE_BYTES: u64 = 64 * 1024 * 1024;
    static SNAP_SEQ: AtomicU64 = AtomicU64::new(1);

    type Sqlite3OpenV2 = unsafe extern "system" fn(
        filename: *const c_char,
        pp_db: *mut *mut c_void,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    type Sqlite3PrepareV2 = unsafe extern "system" fn(
        db: *mut c_void,
        sql: *const c_char,
        n_byte: c_int,
        pp_stmt: *mut *mut c_void,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    type Sqlite3Step = unsafe extern "system" fn(stmt: *mut c_void) -> c_int;
    type Sqlite3ColumnInt64 = unsafe extern "system" fn(stmt: *mut c_void, col: c_int) -> i64;
    type Sqlite3ColumnText = unsafe extern "system" fn(stmt: *mut c_void, col: c_int) -> *const u8;
    type Sqlite3ColumnBlob =
        unsafe extern "system" fn(stmt: *mut c_void, col: c_int) -> *const c_void;
    type Sqlite3ColumnBytes = unsafe extern "system" fn(stmt: *mut c_void, col: c_int) -> c_int;
    type Sqlite3Finalize = unsafe extern "system" fn(stmt: *mut c_void) -> c_int;
    type Sqlite3CloseV2 = unsafe extern "system" fn(db: *mut c_void) -> c_int;

    struct WinSqliteApi {
        _module: HMODULE,
        open_v2: Sqlite3OpenV2,
        prepare_v2: Sqlite3PrepareV2,
        step: Sqlite3Step,
        column_int64: Sqlite3ColumnInt64,
        column_text: Sqlite3ColumnText,
        column_blob: Sqlite3ColumnBlob,
        column_bytes: Sqlite3ColumnBytes,
        finalize: Sqlite3Finalize,
        close_v2: Sqlite3CloseV2,
    }

    // Function pointers loaded from System32 winsqlite3.dll are valid for process lifetime.
    unsafe impl Send for WinSqliteApi {}
    unsafe impl Sync for WinSqliteApi {}

    static SQLITE_API: OnceLock<Option<WinSqliteApi>> = OnceLock::new();

    unsafe fn resolve_sym(module: HMODULE, name: &[u8]) -> Option<*const c_void> {
        let p = GetProcAddress(module, windows::core::PCSTR(name.as_ptr()))?;
        Some(p as *const c_void)
    }

    fn load_winsqlite3() -> Option<&'static WinSqliteApi> {
        SQLITE_API
            .get_or_init(|| unsafe {
                let module =
                    LoadLibraryExW(w!("winsqlite3.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32)
                        .ok()?;
                Some(WinSqliteApi {
                    _module: module,
                    open_v2: std::mem::transmute::<*const c_void, Sqlite3OpenV2>(resolve_sym(
                        module,
                        b"sqlite3_open_v2\0",
                    )?),
                    prepare_v2: std::mem::transmute::<*const c_void, Sqlite3PrepareV2>(
                        resolve_sym(module, b"sqlite3_prepare_v2\0")?,
                    ),
                    step: std::mem::transmute::<*const c_void, Sqlite3Step>(resolve_sym(
                        module,
                        b"sqlite3_step\0",
                    )?),
                    column_int64: std::mem::transmute::<*const c_void, Sqlite3ColumnInt64>(
                        resolve_sym(module, b"sqlite3_column_int64\0")?,
                    ),
                    column_text: std::mem::transmute::<*const c_void, Sqlite3ColumnText>(
                        resolve_sym(module, b"sqlite3_column_text\0")?,
                    ),
                    column_blob: std::mem::transmute::<*const c_void, Sqlite3ColumnBlob>(
                        resolve_sym(module, b"sqlite3_column_blob\0")?,
                    ),
                    column_bytes: std::mem::transmute::<*const c_void, Sqlite3ColumnBytes>(
                        resolve_sym(module, b"sqlite3_column_bytes\0")?,
                    ),
                    finalize: std::mem::transmute::<*const c_void, Sqlite3Finalize>(resolve_sym(
                        module,
                        b"sqlite3_finalize\0",
                    )?),
                    close_v2: std::mem::transmute::<*const c_void, Sqlite3CloseV2>(resolve_sym(
                        module,
                        b"sqlite3_close_v2\0",
                    )?),
                })
            })
            .as_ref()
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_invalid() && !self.0.0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    struct TempDirGuard(PathBuf);
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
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

    struct SqliteDbGuard<'a> {
        api: &'a WinSqliteApi,
        db: *mut c_void,
    }
    impl Drop for SqliteDbGuard<'_> {
        fn drop(&mut self) {
            if !self.db.is_null() {
                unsafe {
                    let _ = (self.api.close_v2)(self.db);
                }
            }
        }
    }

    struct SqliteStmtGuard<'a> {
        api: &'a WinSqliteApi,
        stmt: *mut c_void,
    }
    impl Drop for SqliteStmtGuard<'_> {
        fn drop(&mut self) {
            if !self.stmt.is_null() {
                unsafe {
                    let _ = (self.api.finalize)(self.stmt);
                }
            }
        }
    }

    fn wpn_dir() -> Option<PathBuf> {
        let local = std::env::var_os("LOCALAPPDATA")?;
        Some(PathBuf::from(local).join("Microsoft").join("Windows").join("Notifications"))
    }

    type FileSig = Option<(u64, SystemTime)>;

    fn file_sig(path: &Path) -> FileSig {
        let meta = std::fs::metadata(path).ok()?;
        let modified = meta.modified().ok().unwrap_or(UNIX_EPOCH);
        Some((meta.len(), modified))
    }

    fn snapshot_sig(dir: &Path) -> (FileSig, FileSig) {
        (
            file_sig(&dir.join("wpndatabase.db")),
            file_sig(&dir.join("wpndatabase.db-wal")),
        )
    }

    fn copy_shared_file(src: &Path, dst: &Path) -> Result<bool, String> {
        if !src.exists() {
            return Ok(false);
        }
        let wide_src: Vec<u16> = src
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide_src.as_ptr()),
                GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
            .map_err(|e| format!("open {}: {e}", src.display()))?
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(format!("invalid handle for {}", src.display()));
        }
        let _guard = HandleGuard(handle);
        let mut size: i64 = 0;
        unsafe {
            GetFileSizeEx(handle, &mut size).map_err(|e| format!("size {}: {e}", src.display()))?;
        }
        if size < 0 || size as u64 > MAX_SNAPSHOT_FILE_BYTES {
            return Err(format!("snapshot file out of bounds: {size}"));
        }
        let mut out = std::fs::File::create(dst).map_err(|e| format!("create {}: {e}", dst.display()))?;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let mut read: u32 = 0;
            let ok = unsafe { ReadFile(handle, Some(&mut buf), Some(&mut read), None) };
            if ok.is_err() {
                return Err(format!("read {}: error", src.display()));
            }
            if read == 0 {
                break;
            }
            use std::io::Write;
            out.write_all(&buf[..read as usize])
                .map_err(|e| format!("write {}: {e}", dst.display()))?;
        }
        Ok(true)
    }

    unsafe fn col_text(api: &WinSqliteApi, stmt: *mut c_void, col: c_int) -> String {
        let ptr = (api.column_text)(stmt, col);
        if ptr.is_null() {
            return String::new();
        }
        let len = (api.column_bytes)(stmt, col);
        if len <= 0 {
            return String::new();
        }
        let slice = std::slice::from_raw_parts(ptr, len as usize);
        String::from_utf8_lossy(slice).to_string()
    }

    unsafe fn col_blob(api: &WinSqliteApi, stmt: *mut c_void, col: c_int) -> Vec<u8> {
        let ptr = (api.column_blob)(stmt, col);
        if ptr.is_null() {
            return Vec::new();
        }
        let len = (api.column_bytes)(stmt, col);
        if len <= 0 {
            return Vec::new();
        }
        std::slice::from_raw_parts(ptr as *const u8, len as usize).to_vec()
    }

    fn query_wpn_db(
        api: &WinSqliteApi,
        c_path: &CString,
        open_flags: c_int,
    ) -> Result<Vec<WindowsToastRecord>, String> {
        let mut raw_db: *mut c_void = std::ptr::null_mut();
        let open_rc = unsafe {
            (api.open_v2)(c_path.as_ptr(), &mut raw_db, open_flags, std::ptr::null())
        };
        if open_rc != SQLITE_OK || raw_db.is_null() {
            if !raw_db.is_null() {
                unsafe {
                    let _ = (api.close_v2)(raw_db);
                }
            }
            return Err(format!("sqlite3_open_v2({open_flags}) failed: {open_rc}"));
        }
        let _db_guard = SqliteDbGuard { api, db: raw_db };

        // Optional Metadata.BootId lookup (ignore missing table/column across Windows builds).
        let mut meta_boot_id: Option<i64> = None;
        if let Ok(sql) = CString::new("SELECT Value FROM Metadata WHERE Key = 'BootId' LIMIT 1") {
            let mut raw_stmt: *mut c_void = std::ptr::null_mut();
            let rc = unsafe {
                (api.prepare_v2)(raw_db, sql.as_ptr(), -1, &mut raw_stmt, std::ptr::null_mut())
            };
            if rc == SQLITE_OK && !raw_stmt.is_null() {
                let _stmt_guard = SqliteStmtGuard { api, stmt: raw_stmt };
                if unsafe { (api.step)(raw_stmt) } == SQLITE_ROW {
                    let int_val = unsafe { (api.column_int64)(raw_stmt, 0) };
                    if int_val > 0 {
                        meta_boot_id = Some(int_val);
                    } else {
                        let text_val = unsafe { col_text(api, raw_stmt, 0) };
                        if let Ok(parsed) = text_val.trim().parse::<i64>() {
                            if parsed > 0 {
                                meta_boot_id = Some(parsed);
                            }
                        }
                    }
                }
            }
        }

        // Optional NotificationData template variables (ignore missing table across Windows builds).
        let mut vars_by_id: HashMap<i64, HashMap<String, String>> = HashMap::new();
        if let Ok(sql) = CString::new("SELECT NotificationId, Key, Value FROM NotificationData") {
            let mut raw_stmt: *mut c_void = std::ptr::null_mut();
            let rc = unsafe {
                (api.prepare_v2)(raw_db, sql.as_ptr(), -1, &mut raw_stmt, std::ptr::null_mut())
            };
            if rc == SQLITE_OK && !raw_stmt.is_null() {
                let _stmt_guard = SqliteStmtGuard { api, stmt: raw_stmt };
                while unsafe { (api.step)(raw_stmt) } == SQLITE_ROW {
                    let nid = unsafe { (api.column_int64)(raw_stmt, 0) };
                    let k = unsafe { col_text(api, raw_stmt, 1) };
                    let v = unsafe { col_text(api, raw_stmt, 2) };
                    if !k.is_empty() {
                        vars_by_id.entry(nid).or_default().insert(k, v);
                    }
                }
            }
        }

        let sql_main = CString::new(
            "SELECT n.Id, COALESCE(h.PrimaryId, ''), n.Payload, n.ArrivalTime, \
             COALESCE(n.ExpiryTime, 0), COALESCE(n.ExpiresOnReboot, 0), COALESCE(n.BootId, 0) \
             FROM Notification n \
             LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId \
             WHERE n.Type = 'toast' \
             ORDER BY n.ArrivalTime DESC LIMIT 200",
        )
        .map_err(|_| "invalid sql".to_string())?;

        let mut raw_stmt: *mut c_void = std::ptr::null_mut();
        let prep_rc = unsafe {
            (api.prepare_v2)(
                raw_db,
                sql_main.as_ptr(),
                -1,
                &mut raw_stmt,
                std::ptr::null_mut(),
            )
        };
        if prep_rc != SQLITE_OK || raw_stmt.is_null() {
            return Err(format!("sqlite3_prepare_v2({open_flags}) failed: {prep_rc}"));
        }
        let _stmt_guard = SqliteStmtGuard { api, stmt: raw_stmt };

        let mut records = Vec::new();
        while unsafe { (api.step)(raw_stmt) } == SQLITE_ROW {
            let nid = unsafe { (api.column_int64)(raw_stmt, 0) };
            let app_id = unsafe { col_text(api, raw_stmt, 1) };
            let payload_bytes = unsafe { col_blob(api, raw_stmt, 2) };
            let arrival_ft = unsafe { (api.column_int64)(raw_stmt, 3) };
            let expiry_ft = unsafe { (api.column_int64)(raw_stmt, 4) };
            let expires_on_reboot = unsafe { (api.column_int64)(raw_stmt, 5) } != 0;
            let boot_id = unsafe { (api.column_int64)(raw_stmt, 6) };

            let xml = decode_toast_payload_bytes(&payload_bytes).unwrap_or_default();
            let empty_vars = HashMap::new();
            let vars = vars_by_id.get(&nid).unwrap_or(&empty_vars);
            let parsed = parse_toast_xml(&xml, vars);
            if parsed.title.is_empty() && parsed.message.is_empty() {
                continue;
            }
            let app_name = friendly_app_name(&app_id);
            let arrival_ms = filetime_100ns_to_unix_ms(arrival_ft);
            let expiry_ms = if expiry_ft > 0 {
                let ms = filetime_100ns_to_unix_ms(expiry_ft);
                if ms > 0 { Some(ms) } else { None }
            } else {
                None
            };
            records.push(WindowsToastRecord {
                toast_id: nid.to_string(),
                external_app_id: app_id,
                app_name,
                title: parsed.title,
                message: parsed.message,
                launch_args: parsed.launch_args,
                activation_type: parsed.activation_type,
                has_interactive_actions: parsed.has_interactive_actions,
                arrival_time_ms: arrival_ms,
                expiry_time_ms: expiry_ms,
                expires_on_reboot,
                boot_id: if boot_id > 0 { Some(boot_id) } else { None },
            });
        }

        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let cur_boot_id = meta_boot_id.or_else(|| records.iter().filter_map(|r| r.boot_id).max());
        Ok(filter_active_toasts(records, now_ms, cur_boot_id))
    }

    fn read_snapshot_once(dir: &Path, api: &WinSqliteApi) -> Result<Vec<WindowsToastRecord>, String> {
        let seq = SNAP_SEQ.fetch_add(1, Ordering::AcqRel);
        let temp_dir = std::env::temp_dir()
            .join("superagent-wpn-snap")
            .join(format!("sa-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&temp_dir).map_err(|e| format!("mkdir snap: {e}"))?;
        let _temp_guard = TempDirGuard(temp_dir.clone());

        let db_src = dir.join("wpndatabase.db");
        if !db_src.exists() {
            return Ok(Vec::new());
        }
        let db_dst = temp_dir.join("wpndatabase.db");
        copy_shared_file(&db_src, &db_dst)?;
        let _ = copy_shared_file(&dir.join("wpndatabase.db-wal"), &temp_dir.join("wpndatabase.db-wal"));
        let _ = copy_shared_file(&dir.join("wpndatabase.db-shm"), &temp_dir.join("wpndatabase.db-shm"));

        let c_path = CString::new(db_dst.to_string_lossy().as_bytes())
            .map_err(|_| "invalid db path".to_string())?;
        // Prefer read-only; fall back to read-write ONLY on our private %TEMP% snapshot copy
        // so SQLite can run WAL recovery when active WAL/SHM entries need replay.
        query_wpn_db(api, &c_path, SQLITE_OPEN_READONLY)
            .or_else(|_| query_wpn_db(api, &c_path, SQLITE_OPEN_READWRITE))
    }

    fn friendly_app_name(aumid: &str) -> String {
        if aumid.is_empty() {
            return "Windows".to_string();
        }
        let base = aumid.split('!').next().unwrap_or(aumid);
        let tail = base.split(['\\', '/', '.']).next_back().unwrap_or(base);
        let clean = tail.split('_').next().unwrap_or(tail).trim();
        if clean.is_empty() {
            "Windows".to_string()
        } else {
            clean.to_string()
        }
    }

    pub fn take_wpn_snapshot() -> SysNotifySnapshot {
        let Some(api) = load_winsqlite3() else {
            return SysNotifySnapshot {
                available: false,
                degraded_reason: Some("winsqlite3_unavailable".to_string()),
                items: Vec::new(),
            };
        };
        let Some(dir) = wpn_dir() else {
            return SysNotifySnapshot {
                available: false,
                degraded_reason: Some("localappdata_missing".to_string()),
                items: Vec::new(),
            };
        };
        if !dir.exists() {
            return SysNotifySnapshot {
                available: true,
                degraded_reason: None,
                items: Vec::new(),
            };
        }
        let mut last_err = None;
        for attempt in 0..3 {
            match read_snapshot_once(&dir, api) {
                Ok(items) => {
                    return SysNotifySnapshot {
                        available: true,
                        degraded_reason: None,
                        items,
                    };
                }
                Err(e) => {
                    last_err = Some(e);
                    if attempt < 2 {
                        thread::sleep(Duration::from_millis(150));
                    }
                }
            }
        }
        SysNotifySnapshot {
            available: false,
            degraded_reason: last_err,
            items: Vec::new(),
        }
    }

    fn read_reg_sz(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
        let wide_sub: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        let wide_val: Vec<u16> = value_name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut hkey = HKEY::default();
        if unsafe { RegOpenKeyExW(root, PCWSTR(wide_sub.as_ptr()), None, KEY_READ, &mut hkey) }.is_err() {
            return None;
        }
        let mut ty = REG_VALUE_TYPE::default();
        let mut buf = vec![0u16; 512];
        let mut byte_len = (buf.len() * 2) as u32;
        let res = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(wide_val.as_ptr()),
                None,
                Some(&mut ty),
                Some(buf.as_mut_ptr() as *mut u8),
                Some(&mut byte_len),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if res.is_err() || ty != REG_SZ {
            return None;
        }
        let units = (byte_len as usize / 2).min(buf.len());
        let end = buf[..units].iter().position(|&u| u == 0).unwrap_or(units);
        let s = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        if s.is_empty() { None } else { Some(s) }
    }

    pub fn activate_windows_toast(external_app_id: &str, launch_args: &str) -> bool {
        if external_app_id.is_empty() {
            return false;
        }
        let hkcu_path = format!(r"Software\Classes\AppUserModelId\{external_app_id}");
        let hkcr_path = format!(r"AppUserModelId\{external_app_id}");
        let clsid_str = read_reg_sz(HKEY_CURRENT_USER, &hkcu_path, "CustomActivator")
            .or_else(|| read_reg_sz(HKEY_CLASSES_ROOT, &hkcr_path, "CustomActivator"));

        if let Some(clsid_text) = clsid_str {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            let _co = CoUninitGuard(hr.is_ok());
            let wide_clsid: Vec<u16> = clsid_text.encode_utf16().chain(std::iter::once(0)).collect();
            let clsid: Result<GUID, _> = unsafe { CLSIDFromString(PCWSTR(wide_clsid.as_ptr())) };
            if let Ok(guid) = clsid {
                let callback: Result<INotificationActivationCallback, _> =
                    unsafe { CoCreateInstance(&guid, None, CLSCTX_LOCAL_SERVER) };
                if let Ok(cb) = callback {
                    unsafe {
                        let _ = CoAllowSetForegroundWindow(&cb, None);
                        let wide_aumid: Vec<u16> =
                            external_app_id.encode_utf16().chain(std::iter::once(0)).collect();
                        let wide_args: Vec<u16> =
                            launch_args.encode_utf16().chain(std::iter::once(0)).collect();
                        if cb
                            .Activate(
                                PCWSTR(wide_aumid.as_ptr()),
                                PCWSTR(wide_args.as_ptr()),
                                &[],
                            )
                            .is_ok()
                        {
                            return true;
                        }
                    }
                }
            }
        }

        let target = HSTRING::from(format!(r"shell:AppsFolder\{external_app_id}"));
        let ret = unsafe { ShellExecuteW(None, w!("open"), &target, None, None, SW_SHOWNORMAL) };
        (ret.0 as isize) > 32
    }

    pub fn dismiss_windows_toast(toast_id: &str) -> bool {
        let Ok(id_num) = toast_id.parse::<u32>() else {
            return false;
        };
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _co = CoUninitGuard(hr.is_ok());
        let Ok(listener) = UserNotificationListener::Current() else {
            return false;
        };
        let Ok(access) = listener.GetAccessStatus() else {
            return false;
        };
        if access != UserNotificationListenerAccessStatus::Allowed {
            return false;
        }
        listener.RemoveNotification(id_num).is_ok()
    }

    struct RunningWatcher {
        stop_event: HANDLE,
        thread: Option<JoinHandle<()>>,
    }

    // Win32 Event HANDLE is safe to signal across threads.
    unsafe impl Send for RunningWatcher {}

    pub struct SysNotifyController {
        callbacks: Arc<dyn SysNotifyCallbacks>,
        enabled: AtomicBool,
        watcher: Mutex<Option<RunningWatcher>>,
    }

    impl SysNotifyController {
        pub fn new(callbacks: Arc<dyn SysNotifyCallbacks>) -> Self {
            Self {
                callbacks,
                enabled: AtomicBool::new(false),
                watcher: Mutex::new(None),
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
                let mut guard = match self.watcher.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if guard.is_some() {
                    return;
                }
                let Ok(stop_event) = (unsafe { CreateEventW(None, true, false, None) }) else {
                    self.enabled.store(false, Ordering::Release);
                    return;
                };
                let stop_addr = stop_event.0 as usize;
                let cbs = Arc::clone(&self.callbacks);
                let handle = thread::Builder::new()
                    .name("sys-notify-watch".into())
                    .spawn(move || {
                        let stop_h = HANDLE(stop_addr as *mut c_void);
                        run_watch_loop(stop_h, cbs);
                    })
                    .ok();
                if let Some(t) = handle {
                    *guard = Some(RunningWatcher {
                        stop_event,
                        thread: Some(t),
                    });
                } else {
                    unsafe {
                        let _ = CloseHandle(stop_event);
                    }
                    self.enabled.store(false, Ordering::Release);
                }
            } else {
                self.stop();
            }
        }

        pub fn stop(&self) {
            self.enabled.store(false, Ordering::Release);
            let taken = self.watcher.lock().ok().and_then(|mut g| g.take());
            if let Some(mut w) = taken {
                unsafe {
                    let _ = SetEvent(w.stop_event);
                }
                if let Some(t) = w.thread.take() {
                    let _ = t.join();
                }
                unsafe {
                    let _ = CloseHandle(w.stop_event);
                }
            }
        }
    }

    impl Drop for SysNotifyController {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn run_watch_loop(stop_event: HANDLE, callbacks: Arc<dyn SysNotifyCallbacks>) {
        // Emit initial snapshot immediately upon enabling.
        callbacks.on_sys_notify_snapshot(take_wpn_snapshot());
        let Some(dir) = wpn_dir() else {
            return;
        };
        if !dir.exists() {
            unsafe {
                let _ = WaitForSingleObject(stop_event, INFINITE);
            }
            return;
        }
        let mut last_sig = snapshot_sig(&dir);
        let wide_dir: Vec<u16> = dir
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let notify_handle = unsafe {
            FindFirstChangeNotificationW(
                PCWSTR(wide_dir.as_ptr()),
                false,
                FILE_NOTIFY_CHANGE_FILE_NAME
                    | FILE_NOTIFY_CHANGE_SIZE
                    | FILE_NOTIFY_CHANGE_LAST_WRITE,
            )
        };
        let Ok(change_h) = notify_handle else {
            unsafe {
                let _ = WaitForSingleObject(stop_event, INFINITE);
            }
            return;
        };
        if change_h == INVALID_HANDLE_VALUE {
            unsafe {
                let _ = WaitForSingleObject(stop_event, INFINITE);
            }
            return;
        }

        let handles = [stop_event, change_h];
        loop {
            let wait = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
            if wait == WAIT_OBJECT_0 {
                break;
            }
            if wait.0 == WAIT_OBJECT_0.0 + 1 {
                // 200ms interruptible debounce to coalesce WAL bursts.
                if unsafe { WaitForSingleObject(stop_event, 200) } == WAIT_OBJECT_0 {
                    break;
                }
                // Re-arm BEFORE snapshot so writes occurring during copy/query are never dropped.
                if unsafe { FindNextChangeNotification(change_h) }.is_err() {
                    break;
                }
                let next_sig = snapshot_sig(&dir);
                if next_sig != last_sig {
                    last_sig = next_sig;
                    callbacks.on_sys_notify_snapshot(take_wpn_snapshot());
                }
            } else {
                break;
            }
        }
        unsafe {
            let _ = FindCloseChangeNotification(change_h);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    pub struct SysNotifyController {
        enabled: AtomicBool,
    }

    impl SysNotifyController {
        pub fn new(_callbacks: Arc<dyn SysNotifyCallbacks>) -> Self {
            Self {
                enabled: AtomicBool::new(false),
            }
        }
        pub fn is_enabled(&self) -> bool {
            self.enabled.load(Ordering::Acquire)
        }
        pub fn set_enabled(&self, enabled: bool) {
            self.enabled.store(enabled, Ordering::Release);
        }
        pub fn stop(&self) {
            self.enabled.store(false, Ordering::Release);
        }
    }

    pub fn take_wpn_snapshot() -> SysNotifySnapshot {
        SysNotifySnapshot {
            available: false,
            degraded_reason: Some("unsupported_platform".to_string()),
            items: Vec::new(),
        }
    }

    pub fn activate_windows_toast(_external_app_id: &str, _launch_args: &str) -> bool {
        false
    }

    pub fn dismiss_windows_toast(_toast_id: &str) -> bool {
        false
    }
}

pub use imp::{
    activate_windows_toast, dismiss_windows_toast, take_wpn_snapshot, SysNotifyController,
};
