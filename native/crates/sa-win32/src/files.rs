//! Three-tier full-disk file search:
//! 1) Everything IPC (`QUERY2W`, 500ms timeout, strict bounds & UTF-16 validation; NEVER launches Everything)
//! 2) Windows Search Index (WinRT `StorageFolder::CreateItemQueryWithOptions`, `IndexerOption::OnlyUseIndexer`)
//! 3) Bounded directory traversal fallback

use sa_core::{
    is_blacklisted_search_path, prepare_everything_query, score_search_candidate,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SearchBackend {
    Auto,
    Everything,
    WindowsIndex,
    Fallback,
}

impl SearchBackend {
    pub fn from_str_opt(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("everything") => Self::Everything,
            Some("windows-index") => Self::WindowsIndex,
            Some("fallback") => Self::Fallback,
            _ => Self::Auto,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Everything => "everything",
            Self::WindowsIndex => "windows-index",
            Self::Fallback => "fallback",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchItem {
    pub path: String,
    pub name: String,
    pub dir: String,
    pub is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ext: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResult {
    pub backend_used: String,
    pub items: Vec<FileSearchItem>,
}

pub fn search_files(
    query: &str,
    limit: usize,
    backend: SearchBackend,
    repo_root: Option<&str>,
) -> FileSearchResult {
    let q = query.trim();
    let max_items = limit.clamp(1, 30);
    if q.is_empty() {
        return FileSearchResult {
            backend_used: "none".into(),
            items: Vec::new(),
        };
    }

    match backend {
        SearchBackend::Everything => {
            let items = search_everything(q, max_items).unwrap_or_default();
            FileSearchResult {
                backend_used: "everything".into(),
                items,
            }
        }
        SearchBackend::WindowsIndex => {
            let items = search_windows_index(q, max_items, repo_root).unwrap_or_default();
            FileSearchResult {
                backend_used: "windows-index".into(),
                items,
            }
        }
        SearchBackend::Fallback => FileSearchResult {
            backend_used: "fallback".into(),
            items: search_fallback(q, max_items, repo_root),
        },
        SearchBackend::Auto => {
            if let Some(items) = search_everything(q, max_items) {
                return FileSearchResult {
                    backend_used: "everything".into(),
                    items,
                };
            }
            if let Some(items) = search_windows_index(q, max_items, repo_root) {
                return FileSearchResult {
                    backend_used: "windows-index".into(),
                    items,
                };
            }
            FileSearchResult {
                backend_used: "fallback".into(),
                items: search_fallback(q, max_items, repo_root),
            }
        }
    }
}

fn build_file_item(full_path: String, is_dir: bool) -> FileSearchItem {
    let p = Path::new(&full_path);
    let name = p
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| full_path.clone());
    let dir = p
        .parent()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let ext = if !is_dir {
        p.extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e.to_ascii_lowercase()))
    } else {
        None
    };
    FileSearchItem {
        path: full_path,
        name,
        dir,
        is_dir,
        ext,
    }
}

fn default_roots(repo_root: Option<&str>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        let key = p.to_string_lossy().to_lowercase();
        if !key.is_empty() && p.exists() && seen.insert(key) {
            roots.push(p);
        }
    };
    if let Some(r) = repo_root {
        if !r.trim().is_empty() {
            push(PathBuf::from(r));
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let h = PathBuf::from(home);
        push(h.join("Desktop"));
        push(h.join("Documents"));
        push(h.join("Downloads"));
    }
    roots
}

#[cfg(windows)]
fn search_everything(raw_query: &str, max_items: usize) -> Option<Vec<FileSearchItem>> {
    use sa_core::decode_utf16_strict;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::sync::Once;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::DataExchange::COPYDATASTRUCT;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::UI::WindowsAndMessaging::{
        ChangeWindowMessageFilterEx, CreateWindowExW, DefWindowProcW, DestroyWindow,
        DispatchMessageW, FindWindowW, MsgWaitForMultipleObjectsEx, PeekMessageW, RegisterClassW,
        SendMessageTimeoutW, TranslateMessage, MSG, MSGFLT_ALLOW, MWMO_INPUTAVAILABLE, PM_REMOVE,
        QS_ALLINPUT, SMTO_ABORTIFHUNG, WM_COPYDATA, WNDCLASSW, WS_POPUP,
    };

    const EVERYTHING_IPC_COPYDATA_QUERY2W: usize = 18;
    const EVERYTHING_IPC_QUERY2_REQ_FULL_PATH: u32 = 0x0000_0004;
    const EVERYTHING_IPC_FOLDER_FLAG: u32 = 0x0000_0001;
    const REPLY_CLASS: windows::core::PCWSTR = w!("SuperagentEverythingReply");
    const REPLY_ID: usize = 0x5A45_5652;

    thread_local! {
        static REPLY_BYTES: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
    }
    static REG: Once = Once::new();

    unsafe extern "system" fn reply_wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_COPYDATA && lparam.0 != 0 {
            let cds = &*(lparam.0 as *const COPYDATASTRUCT);
            if cds.dwData == REPLY_ID && !cds.lpData.is_null() && cds.cbData > 0 && cds.cbData <= 8 * 1024 * 1024 {
                let slice = std::slice::from_raw_parts(cds.lpData as *const u8, cds.cbData as usize);
                REPLY_BYTES.with(|slot| {
                    *slot.borrow_mut() = Some(slice.to_vec());
                });
                return LRESULT(1);
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    let ev_hwnd = unsafe {
        FindWindowW(w!("EVERYTHING_TASKBAR_NOTIFICATION"), None)
            .ok()
            .filter(|h| !h.0.is_null())
            .or_else(|| {
                FindWindowW(w!("EVERYTHING_TASKBAR_NOTIFICATION_(1.5a)"), None)
                    .ok()
                    .filter(|h| !h.0.is_null())
            })
    }?;

    let ev_query = prepare_everything_query(raw_query).ok()?;

    REG.call_once(|| unsafe {
        let hinst = GetModuleHandleW(None).unwrap_or_default();
        let wc = WNDCLASSW {
            lpfnWndProc: Some(reply_wnd_proc),
            hInstance: hinst.into(),
            lpszClassName: REPLY_CLASS,
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
    });

    let hinst = unsafe { GetModuleHandleW(None).unwrap_or_default() };
    let reply_hwnd = unsafe {
        CreateWindowExW(
            Default::default(),
            REPLY_CLASS,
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
        .ok()?
    };
    unsafe {
        let _ = ChangeWindowMessageFilterEx(reply_hwnd, WM_COPYDATA, MSGFLT_ALLOW, None);
    }

    #[repr(C, packed)]
    struct Query2Header {
        reply_hwnd: u32,
        reply_copydata_message: u32,
        search_flags: u32,
        offset: u32,
        max_results: u32,
        request_flags: u32,
        sort_type: u32,
    }

    let query_u16: Vec<u16> = ev_query.encode_utf16().chain(Some(0)).collect();
    let mut payload = Vec::with_capacity(size_of::<Query2Header>() + query_u16.len() * 2);
    let hdr = Query2Header {
        reply_hwnd: reply_hwnd.0 as usize as u32,
        reply_copydata_message: REPLY_ID as u32,
        search_flags: 0,
        offset: 0,
        max_results: (max_items * 6).min(180) as u32,
        request_flags: EVERYTHING_IPC_QUERY2_REQ_FULL_PATH,
        sort_type: 1, // name ascending
    };
    let hdr_bytes = unsafe {
        std::slice::from_raw_parts(&hdr as *const Query2Header as *const u8, size_of::<Query2Header>())
    };
    payload.extend_from_slice(hdr_bytes);
    for u in query_u16 {
        payload.extend_from_slice(&u.to_le_bytes());
    }

    REPLY_BYTES.with(|slot| *slot.borrow_mut() = None);
    let cds = COPYDATASTRUCT {
        dwData: EVERYTHING_IPC_COPYDATA_QUERY2W,
        cbData: payload.len() as u32,
        lpData: payload.as_mut_ptr() as *mut c_void,
    };
    let mut send_res = 0usize;
    let sent = unsafe {
        SendMessageTimeoutW(
            ev_hwnd,
            WM_COPYDATA,
            WPARAM(reply_hwnd.0 as usize),
            LPARAM(&cds as *const COPYDATASTRUCT as isize),
            SMTO_ABORTIFHUNG,
            500,
            Some(&mut send_res),
        )
    };
    let mut reply = None;
    if sent.0 != 0 {
        let deadline = unsafe { GetTickCount64() } + 500;
        loop {
            let mut msg = MSG::default();
            while unsafe { PeekMessageW(&mut msg, Some(reply_hwnd), 0, 0, PM_REMOVE).as_bool() } {
                unsafe {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            if let Some(buf) = REPLY_BYTES.with(|slot| slot.borrow_mut().take()) {
                reply = Some(buf);
                break;
            }
            let now = unsafe { GetTickCount64() };
            if now >= deadline {
                break;
            }
            let wait_ms = (deadline - now).min(50) as u32;
            unsafe {
                let _ = MsgWaitForMultipleObjectsEx(None, wait_ms, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            }
        }
    }
    unsafe { let _ = DestroyWindow(reply_hwnd); }

    let buf = reply?;
    // EVERYTHING_IPC_LIST2: totitems (u32), numitems (u32), offset (u32), sort_type (u32), request_flags (u32)
    if buf.len() < 20 {
        return None;
    }
    let num_items = u32::from_le_bytes(buf[4..8].try_into().ok()?) as usize;
    let items_base = 20usize;
    let max_possible = (buf.len() - items_base) / 8;
    let count = num_items.min(max_possible).min(512);

    let mut scored = Vec::new();
    for i in 0..count {
        let off = items_base + i * 8;
        let flags = u32::from_le_bytes(buf[off..off + 4].try_into().ok()?);
        let data_off = u32::from_le_bytes(buf[off + 4..off + 8].try_into().ok()?) as usize;
        if data_off.checked_add(4).map(|e| e > buf.len()).unwrap_or(true) {
            continue;
        }
        let char_len = u32::from_le_bytes(buf[data_off..data_off + 4].try_into().ok()?) as usize;
        let str_start = data_off + 4;
        let str_bytes = match char_len.checked_mul(2) {
            Some(b) => b,
            None => continue,
        };
        let str_end = match str_start.checked_add(str_bytes) {
            Some(e) if e <= buf.len() => e,
            _ => continue,
        };
        let units: Vec<u16> = buf[str_start..str_end]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        // Strict UTF-16 decode skips malformed items without panicking or corrupting results.
        let Some(full_path) = decode_utf16_strict(&units) else { continue };
        if is_blacklisted_search_path(&full_path) {
            continue;
        }
        let is_dir = (flags & EVERYTHING_IPC_FOLDER_FLAG) != 0;
        let item = build_file_item(full_path, is_dir);
        if let Some(score) = score_search_candidate(&item.name, &item.path, raw_query) {
            scored.push((score, item));
        }
    }
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.len().cmp(&b.1.name.len())));
    scored.truncate(max_items);
    Some(scored.into_iter().map(|s| s.1).collect())
}

#[cfg(not(windows))]
fn search_everything(_raw_query: &str, _max_items: usize) -> Option<Vec<FileSearchItem>> {
    None
}

#[cfg(windows)]
fn search_windows_index(
    raw_query: &str,
    max_items: usize,
    repo_root: Option<&str>,
) -> Option<Vec<FileSearchItem>> {
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;
    use windows::core::HSTRING;
    use windows::Storage::Search::{FolderDepth, IndexerOption, QueryOptions};
    use windows::Storage::{StorageFolder, StorageItemTypes};
    use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

    let aqs_term = sa_core::sanitize_aqs_filename_term(raw_query)?;
    let q_owned = raw_query.to_string();
    let roots = default_roots(repo_root);
    if roots.is_empty() {
        return None;
    }

    let (tx, rx) = mpsc::sync_channel(1);
    let _ = thread::Builder::new()
        .name("sa-win-index".into())
        .spawn(move || {
            let ro = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
            let need_uninit = ro.is_ok();
            let mut scored = Vec::new();
            let mut queried_any = false;
            let filter_str = format!("System.FileName:~\"{aqs_term}\"");
            for root in roots {
                let path_h = HSTRING::from(root.to_string_lossy().as_ref());
                let Ok(op) = StorageFolder::GetFolderFromPathAsync(&path_h) else { continue };
                let Ok(folder) = op.join() else { continue };
                let Ok(opts) = QueryOptions::new() else { continue };
                let _ = opts.SetIndexerOption(IndexerOption::OnlyUseIndexer);
                let _ = opts.SetFolderDepth(FolderDepth::Deep);
                let _ = opts.SetApplicationSearchFilter(&HSTRING::from(filter_str.as_str()));
                let Ok(query_obj) = folder.CreateItemQueryWithOptions(&opts) else { continue };
                let Ok(items_op) = query_obj.GetItemsAsync(0, (max_items * 2).min(60) as u32) else { continue };
                queried_any = true;
                if let Ok(list) = items_op.join() {
                    let count = list.Size().unwrap_or(0);
                    for i in 0..count {
                        if let Ok(si) = list.GetAt(i) {
                            let full_path = si.Path().map(|p| p.to_string()).unwrap_or_default();
                            if full_path.is_empty() || is_blacklisted_search_path(&full_path) {
                                continue;
                            }
                            let is_dir = si.IsOfType(StorageItemTypes::Folder).unwrap_or(false);
                            let item = build_file_item(full_path, is_dir);
                            if let Some(sc) = score_search_candidate(&item.name, &item.path, &q_owned) {
                                scored.push((sc, item));
                            }
                        }
                    }
                }
            }
            if need_uninit {
                unsafe { RoUninitialize(); }
            }
            if !queried_any {
                let _ = tx.send(None);
                return;
            }
            scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.len().cmp(&b.1.name.len())));
            scored.truncate(max_items);
            let _ = tx.send(Some(scored.into_iter().map(|s| s.1).collect()));
        });

    rx.recv_timeout(Duration::from_millis(1500)).ok().flatten()
}

#[cfg(not(windows))]
fn search_windows_index(
    _raw_query: &str,
    _max_items: usize,
    _repo_root: Option<&str>,
) -> Option<Vec<FileSearchItem>> {
    None
}

fn search_fallback(raw_query: &str, max_items: usize, repo_root: Option<&str>) -> Vec<FileSearchItem> {
    const MAX_INDEX: usize = 2500;
    const SKIP_DIRS: &[&str] = &[
        "node_modules",
        ".git",
        ".trajectories",
        "out",
        "dist",
        ".vite",
        "__pycache__",
        "$recycle.bin",
    ];
    let roots = default_roots(repo_root);
    let mut indexed = Vec::new();
    let mut seen = HashSet::new();
    let per_root = (MAX_INDEX / roots.len().max(1)).max(400);

    fn walk(
        dir: &Path,
        depth: usize,
        max_cap: usize,
        skip: &[&str],
        out: &mut Vec<FileSearchItem>,
        seen: &mut HashSet<String>,
    ) {
        if depth > 3 || out.len() >= max_cap {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else { return };
        for entry in rd.flatten() {
            if out.len() >= max_cap {
                return;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.is_empty() || name.starts_with('.') {
                continue;
            }
            let path = entry.path();
            let is_dir = path.is_dir();
            if is_dir && skip.contains(&name.to_ascii_lowercase().as_str()) {
                continue;
            }
            let full = path.to_string_lossy().to_string();
            let norm = full.to_lowercase();
            if !seen.insert(norm) {
                continue;
            }
            out.push(build_file_item(full, is_dir));
            if is_dir && depth < 3 {
                walk(&path, depth + 1, max_cap, skip, out, seen);
            }
        }
    }

    for root in roots {
        let cap = MAX_INDEX.min(indexed.len() + per_root);
        walk(&root, 0, cap, SKIP_DIRS, &mut indexed, &mut seen);
        if indexed.len() >= MAX_INDEX {
            break;
        }
    }

    let mut scored: Vec<(i32, FileSearchItem)> = indexed
        .into_iter()
        .filter_map(|item| {
            score_search_candidate(&item.name, &item.path, raw_query).map(|sc| (sc, item))
        })
        .collect();
    scored.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.name.len().cmp(&b.1.name.len()))
            .then_with(|| a.1.name.cmp(&b.1.name))
    });
    scored.truncate(max_items);
    scored.into_iter().map(|s| s.1).collect()
}
