//! Zero-panic pure-Rust parser and state machine for Windows `NOTIFYICONDATA`,
//! `Shell_NotifyIconGetRect`, `TaskbandHWND` badges/progress, and flash detection.

use crate::layout_room::RectPx;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

pub const SHELLTRAYDATA_SIGNATURE: u32 = 0x3475_3423;

pub const NIM_ADD: u32 = 0;
pub const NIM_MODIFY: u32 = 1;
pub const NIM_DELETE: u32 = 2;
pub const NIM_SETFOCUS: u32 = 3;
pub const NIM_SETVERSION: u32 = 4;

pub const NIF_MESSAGE: u32 = 0x01;
pub const NIF_ICON: u32 = 0x02;
pub const NIF_TIP: u32 = 0x04;
pub const NIF_STATE: u32 = 0x08;
pub const NIF_INFO: u32 = 0x10;
pub const NIF_GUID: u32 = 0x20;
pub const NIF_REALTIME: u32 = 0x40;
pub const NIF_SHOWTIP: u32 = 0x80;

pub const NIS_HIDDEN: u32 = 0x01;
pub const NIS_SHAREDICON: u32 = 0x02;

pub const NOTIFYICON_VERSION_3: u32 = 3;
pub const NOTIFYICON_VERSION_4: u32 = 4;

pub const TRAY_FLASH_WINDOW_MS: u64 = 2500;
pub const TRAY_FLASH_MIN_TOGGLES: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TrayGuid(pub [u8; 16]);

impl TrayGuid {
    pub fn is_zero(&self) -> bool {
        self.0.iter().all(|&b| b == 0)
    }

    pub fn from_slice(slice: &[u8]) -> Option<Self> {
        let arr: [u8; 16] = slice.try_into().ok()?;
        Some(Self(arr))
    }

    pub fn to_canonical_string(&self) -> String {
        let d1 = read_u32_le(&self.0, 0).unwrap_or(0);
        let d2 = read_u16_le(&self.0, 4).unwrap_or(0);
        let d3 = read_u16_le(&self.0, 6).unwrap_or(0);
        format!(
            "{{{:08X}-{:04X}-{:04X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}}}",
            d1, d2, d3, self.0[8], self.0[9], self.0[10], self.0[11], self.0[12], self.0[13], self.0[14], self.0[15]
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedNotifyIconPacket {
    pub message: u32,
    pub cb_size: u32,
    pub hwnd: u64,
    pub uid: u32,
    pub flags: u32,
    pub callback_message: u32,
    pub hicon: u64,
    pub tip: Option<String>,
    pub state: Option<u32>,
    pub state_mask: Option<u32>,
    pub version: Option<u32>,
    pub guid: Option<TrayGuid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayRectPart {
    TopLeft = 1,
    BottomRight = 2,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedNotifyIconRectQuery {
    pub part: TrayRectPart,
    pub hwnd: u64,
    pub uid: u32,
    pub guid: Option<TrayGuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayIconRecord {
    pub id: String,
    pub pin_key: String,
    pub hwnd: u64,
    pub uid: u32,
    pub guid: Option<String>,
    pub owner_pid: u32,
    pub exe_path: Option<String>,
    pub callback_message: u32,
    pub version: u32,
    pub tip: String,
    pub hidden: bool,
    pub hicon: u64,
    pub is_self: bool,
    pub flashing: bool,
    #[serde(skip_serializing)]
    pub last_icon_empty: bool,
    #[serde(skip_serializing)]
    pub flash_timestamps: VecDeque<u64>,
    pub reported_rect: Option<RectPx>,
    pub icon_png_base64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskbandBadge {
    pub hwnd: u64,
    pub has_overlay: bool,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskbandProgress {
    pub hwnd: u64,
    pub state: u32,
    pub completed: u64,
    pub total: u64,
}

fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let s = buf.get(off..off.checked_add(2)?)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let s = buf.get(off..off.checked_add(4)?)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn read_u64_le(buf: &[u8], off: usize) -> Option<u64> {
    let s = buf.get(off..off.checked_add(8)?)?;
    Some(u64::from_le_bytes([
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
    ]))
}

fn read_guid(buf: &[u8], off: usize) -> Option<TrayGuid> {
    let s = buf.get(off..off.checked_add(16)?)?;
    let g = TrayGuid::from_slice(s)?;
    if g.is_zero() {
        None
    } else {
        Some(g)
    }
}

fn decode_utf16_z(buf: &[u8], off: usize, max_wchars: usize) -> Option<String> {
    let byte_len = max_wchars.checked_mul(2)?;
    let slice = buf.get(off..off.checked_add(byte_len)?)?;
    let mut units = Vec::with_capacity(max_wchars.min(128));
    for chunk in slice.as_chunks::<2>().0 {
        let u = u16::from_le_bytes([chunk[0], chunk[1]]);
        if u == 0 {
            break;
        }
        units.push(u);
    }
    Some(String::from_utf16_lossy(&units).trim().to_string())
}

/// Parses `WM_COPYDATA` payload for `dwData == 1` (`SHELLTRAYDATA`).
/// Supports both 32-bit wire ABI (`cbSize < 968`, including V1/V2/V3/V4) and 64-bit native ABI (`cbSize >= 968`).
/// Never panics on malformed or truncated buffers.
pub fn parse_shell_tray_data(raw: &[u8]) -> Option<ParsedNotifyIconPacket> {
    if raw.len() < 28 {
        return None;
    }
    let sig = read_u32_le(raw, 0)?;
    if sig != SHELLTRAYDATA_SIGNATURE {
        return None;
    }
    let message = read_u32_le(raw, 4)?;
    let nid = raw.get(8..)?;
    let cb_size = read_u32_le(nid, 0)?;
    if cb_size < 24 || (cb_size as usize) > nid.len() {
        return None;
    }
    let bounded = nid.get(..cb_size as usize)?;

    // Windows Shell always serializes NOTIFYICONDATA32W across processes (`cbSize` 152..956),
    // while synthetic/native 64-bit callers use `cbSize >= 968` (976 on x64 V4).
    let is_64 = cb_size >= 968;
    let (hwnd, uid, flags, callback_message, hicon, tip_off, tip_max, state_off, info_end, guid_off, ver_off) =
        if is_64 {
            // x64 NOTIFYICONDATAW:
            // 0: cbSize (4), 4: pad (4), 8: hWnd (8), 16: uID (4), 20: uFlags (4),
            // 24: uCallbackMessage (4), 28: pad (4), 32: hIcon (8), 40: szTip[128] (256),
            // 296: dwState (4), 300: dwStateMask (4), 304: szInfo[256] (512),
            // 816: uTimeout/uVersion (4), 820: szInfoTitle[64] (128), 948: dwInfoFlags (4),
            // 952: guidItem (16), 968: hBalloonIcon (8)
            let h = read_u64_le(bounded, 8)?;
            let u = read_u32_le(bounded, 16)?;
            let f = read_u32_le(bounded, 20)?;
            let cb = read_u32_le(bounded, 24)?;
            let ic = read_u64_le(bounded, 32)?;
            (h, u, f, cb, ic, 40usize, 128usize, 296usize, 816usize, 952usize, 816usize)
        } else {
            // x86 wire NOTIFYICONDATA32W:
            // 0: cbSize (4), 4: hWnd (4), 8: uID (4), 12: uFlags (4),
            // 16: uCallbackMessage (4), 20: hIcon (4)
            // V1 (152): 24: szTip[64] (128)
            // V2 (>= 280): 24: szTip[128] (256), 280: dwState (4), 284: dwStateMask (4),
            //   288: szInfo[256] (512), 800: uTimeout/uVersion (4), 804: szInfoTitle[64] (128),
            //   932: dwInfoFlags (4)
            // V3 (>= 952): 936: guidItem (16)
            // V4 (>= 956): 952: hBalloonIcon (4)
            let h = read_u32_le(bounded, 4)? as u64;
            let u = read_u32_le(bounded, 8)?;
            let f = read_u32_le(bounded, 12)?;
            let cb = read_u32_le(bounded, 16)?;
            let ic = read_u32_le(bounded, 20)? as u64;
            let tip_chars = if cb_size >= 280 { 128 } else { 64 };
            (h, u, f, cb, ic, 24usize, tip_chars, 280usize, 800usize, 936usize, 800usize)
        };

    let tip = if (flags & NIF_TIP) != 0 {
        decode_utf16_z(bounded, tip_off, tip_max)
    } else {
        None
    };
    let (state, state_mask) = if (flags & NIF_STATE) != 0 && bounded.len() >= state_off + 8 {
        (read_u32_le(bounded, state_off), read_u32_le(bounded, state_off + 4))
    } else {
        (None, None)
    };
    let version = if message == NIM_SETVERSION && bounded.len() >= ver_off + 4 {
        read_u32_le(bounded, ver_off)
    } else {
        None
    };
    let guid = if (flags & NIF_GUID) != 0 && bounded.len() >= guid_off + 16 {
        read_guid(bounded, guid_off)
    } else {
        None
    };
    let _ = info_end;

    Some(ParsedNotifyIconPacket {
        message,
        cb_size,
        hwnd,
        uid,
        flags,
        callback_message,
        hicon,
        tip,
        state,
        state_mask,
        version,
        guid,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppBarMsgLayout {
    WireV1,
    WireV2,
    Native64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedAppBarMsgData {
    pub layout: AppBarMsgLayout,
    pub abd_len: usize,
    pub dw_message: u32,
    pub h_shared_memory: u64,
    pub dw_source_process_id: u32,
    pub shared_handle_offset: usize,
    pub shared_handle_width: usize,
    pub src_pid_offset: usize,
}

/// Strictly parses `WM_COPYDATA(dwData = 0)` `APPBARMSGDATA` across:
/// - `WireV2` (56B standard cross-bitness wire layout: `cbSize=40`, `dwMessage@40`, `hShared@44(u32)`, `srcPid@48`)
/// - `WireV1` (48B legacy wire layout: `cbSize=36`, `dwMessage@36`, `hShared@40(u32)`, `srcPid@44`)
/// - `Native64` (68+B x64 layout: `cbSize=48`, `dwMessage@48`, pad@52..56, `hShared@56(u64)`, `srcPid@64`)
pub fn parse_appbar_msg_data(raw: &[u8]) -> Option<ParsedAppBarMsgData> {
    let cb_size = read_u32_le(raw, 0)?;
    if cb_size == 40 && raw.len() >= 52 {
        Some(ParsedAppBarMsgData {
            layout: AppBarMsgLayout::WireV2,
            abd_len: 40,
            dw_message: read_u32_le(raw, 40)?,
            h_shared_memory: read_u32_le(raw, 44)? as u64,
            dw_source_process_id: read_u32_le(raw, 48)?,
            shared_handle_offset: 44,
            shared_handle_width: 4,
            src_pid_offset: 48,
        })
    } else if cb_size == 36 && raw.len() >= 48 {
        Some(ParsedAppBarMsgData {
            layout: AppBarMsgLayout::WireV1,
            abd_len: 36,
            dw_message: read_u32_le(raw, 36)?,
            h_shared_memory: read_u32_le(raw, 40)? as u64,
            dw_source_process_id: read_u32_le(raw, 44)?,
            shared_handle_offset: 40,
            shared_handle_width: 4,
            src_pid_offset: 44,
        })
    } else if cb_size == 48 && raw.len() >= 68 {
        Some(ParsedAppBarMsgData {
            layout: AppBarMsgLayout::Native64,
            abd_len: 48,
            dw_message: read_u32_le(raw, 48)?,
            h_shared_memory: read_u64_le(raw, 56)?,
            dw_source_process_id: read_u32_le(raw, 64)?,
            shared_handle_offset: 56,
            shared_handle_width: 8,
            src_pid_offset: 64,
        })
    } else {
        None
    }
}

/// Parses `WM_COPYDATA` payload for `dwData == 3` (`Shell_NotifyIconGetRect`).
/// Supports:
/// - 36-byte Windows wire layout: sig(4) + part(4) + cbSize=32(4) + hWnd32(4) + uID(4) + guid(16)
/// - 44/48-byte 64-bit layout: sig(4) + part(4) + cbSize=40(4) + pad(4) + hWnd64(8) + uID(4) + guid(16)
/// - 32-byte compact layout: sig(4) + part(4) + hWnd32(4) + uID(4) + guid(16)
pub fn parse_notify_icon_rect_query(raw: &[u8]) -> Option<ParsedNotifyIconRectQuery> {
    if raw.len() < 32 {
        return None;
    }
    if read_u32_le(raw, 0)? != SHELLTRAYDATA_SIGNATURE {
        return None;
    }
    let part = match read_u32_le(raw, 4)? {
        1 => TrayRectPart::TopLeft,
        2 => TrayRectPart::BottomRight,
        _ => return None,
    };
    let w2 = read_u32_le(raw, 8)?;
    if w2 == 40 && raw.len() >= 44 {
        let hwnd = read_u64_le(raw, 16)?;
        let uid = read_u32_le(raw, 24)?;
        let guid = read_guid(raw, 28);
        return Some(ParsedNotifyIconRectQuery { part, hwnd, uid, guid });
    }
    if w2 == 32 && raw.len() >= 36 {
        let hwnd = read_u32_le(raw, 12)? as u64;
        let uid = read_u32_le(raw, 16)?;
        let guid = read_guid(raw, 20);
        return Some(ParsedNotifyIconRectQuery { part, hwnd, uid, guid });
    }
    let hwnd = w2 as u64;
    let uid = read_u32_le(raw, 12)?;
    let guid = read_guid(raw, 16);
    Some(ParsedNotifyIconRectQuery { part, hwnd, uid, guid })
}

/// Packs `(x, y)` corner coordinates into Win32 `LRESULT` matching `Shell_NotifyIconGetRect`.
pub fn pack_notify_icon_rect_lresult(rect: RectPx, part: TrayRectPart) -> isize {
    let (x, y) = match part {
        TrayRectPart::TopLeft => (rect.left, rect.top),
        TrayRectPart::BottomRight => (rect.right, rect.bottom),
    };
    let lo = (x as i16 as u16) as u32;
    let hi = ((y as i16 as u16) as u32) << 16;
    (hi | lo) as isize
}

/// Unpacks signed `(x, y)` screen coordinates from a packed `Shell_NotifyIconGetRect` `LRESULT`.
pub fn unpack_notify_icon_rect_lresult(lres: isize) -> (i16, i16) {
    let packed = lres as u32;
    let x = (packed & 0xFFFF) as u16 as i16;
    let y = ((packed >> 16) & 0xFFFF) as u16 as i16;
    (x, y)
}

fn compute_pin_key(guid: Option<&str>, exe_path: Option<&str>, hwnd: u64, uid: u32) -> String {
    if let Some(g) = guid {
        return format!("guid:{g}");
    }
    if let Some(exe) = exe_path {
        let trimmed = exe.trim().to_ascii_lowercase();
        if !trimmed.is_empty() {
            return format!("exe:{trimmed}:{uid}");
        }
    }
    format!("hwnd:{hwnd}:{uid}")
}

pub struct TrayIconStore {
    electron_pid: u32,
    next_seq: u64,
    icons: HashMap<String, TrayIconRecord>,
    badges: HashMap<u64, TaskbandBadge>,
    progress: HashMap<u64, TaskbandProgress>,
}

impl TrayIconStore {
    pub fn new(electron_pid: u32) -> Self {
        Self {
            electron_pid,
            next_seq: 1,
            icons: HashMap::new(),
            badges: HashMap::new(),
            progress: HashMap::new(),
        }
    }

    fn find_key(&self, hwnd: u64, uid: u32, guid: Option<&str>, owner_pid: u32) -> Option<String> {
        if let Some(g) = guid {
            if let Some((k, _)) = self.icons.iter().find(|(_, r)| r.guid.as_deref() == Some(g)) {
                return Some(k.clone());
            }
        }
        if hwnd != 0 {
            if let Some((k, _)) = self.icons.iter().find(|(_, r)| r.hwnd == hwnd && r.uid == uid) {
                return Some(k.clone());
            }
        } else if owner_pid != 0 {
            if let Some((k, _)) = self
                .icons
                .iter()
                .find(|(_, r)| r.owner_pid == owner_pid && r.uid == uid)
            {
                return Some(k.clone());
            }
        }
        None
    }

    pub fn apply_packet(
        &mut self,
        pkt: &ParsedNotifyIconPacket,
        owner_pid: u32,
        exe_path: Option<String>,
        now_ms: u64,
    ) -> Option<String> {
        let guid_str = pkt.guid.as_ref().map(|g| g.to_canonical_string());
        let existing_key = self.find_key(pkt.hwnd, pkt.uid, guid_str.as_deref(), owner_pid);

        match pkt.message {
            NIM_DELETE => {
                if let Some(k) = existing_key {
                    self.icons.remove(&k);
                    return Some(k);
                }
                None
            }
            NIM_ADD | NIM_MODIFY => {
                if pkt.message == NIM_MODIFY
                    && existing_key.is_none()
                    && pkt.hwnd == 0
                    && guid_str.is_none()
                {
                    return None;
                }
                let key = if let Some(k) = existing_key {
                    k
                } else {
                    let seq = self.next_seq;
                    self.next_seq += 1;
                    let id = format!("tray-{seq}");
                    let pin_key = compute_pin_key(guid_str.as_deref(), exe_path.as_deref(), pkt.hwnd, pkt.uid);
                    let is_self = self.electron_pid != 0 && owner_pid == self.electron_pid;
                    self.icons.insert(
                        id.clone(),
                        TrayIconRecord {
                            id: id.clone(),
                            pin_key,
                            hwnd: pkt.hwnd,
                            uid: pkt.uid,
                            guid: guid_str.clone(),
                            owner_pid,
                            exe_path: exe_path.clone(),
                            callback_message: 0,
                            version: 0,
                            tip: String::new(),
                            hidden: false,
                            hicon: 0,
                            is_self,
                            flashing: false,
                            last_icon_empty: false,
                            flash_timestamps: VecDeque::new(),
                            reported_rect: None,
                            icon_png_base64: None,
                        },
                    );
                    id
                };

                if let Some(rec) = self.icons.get_mut(&key) {
                    if pkt.hwnd != 0 {
                        rec.hwnd = pkt.hwnd;
                    }
                    if owner_pid != 0 {
                        rec.owner_pid = owner_pid;
                        rec.is_self = self.electron_pid != 0 && owner_pid == self.electron_pid;
                    }
                    if exe_path.is_some() && rec.exe_path.is_none() {
                        rec.exe_path = exe_path;
                    }
                    if guid_str.is_some() && rec.guid.is_none() {
                        rec.guid = guid_str;
                    }
                    rec.pin_key = compute_pin_key(
                        rec.guid.as_deref(),
                        rec.exe_path.as_deref(),
                        rec.hwnd,
                        rec.uid,
                    );
                    if (pkt.flags & NIF_MESSAGE) != 0 && pkt.callback_message != 0 {
                        rec.callback_message = pkt.callback_message;
                    }
                    if (pkt.flags & NIF_TIP) != 0 {
                        if let Some(ref tip) = pkt.tip {
                            rec.tip = tip.clone();
                        }
                    }
                    if (pkt.flags & NIF_STATE) != 0 {
                        if let (Some(st), Some(mask)) = (pkt.state, pkt.state_mask) {
                            if (mask & NIS_HIDDEN) != 0 {
                                rec.hidden = (st & NIS_HIDDEN) != 0;
                            }
                        }
                    }
                    if (pkt.flags & NIF_ICON) != 0 {
                        let is_empty = pkt.hicon == 0;
                        if pkt.hicon != rec.hicon && is_empty != rec.last_icon_empty {
                            rec.flash_timestamps.push_back(now_ms);
                            while let Some(&front) = rec.flash_timestamps.front() {
                                if now_ms.saturating_sub(front) > TRAY_FLASH_WINDOW_MS {
                                    rec.flash_timestamps.pop_front();
                                } else {
                                    break;
                                }
                            }
                            rec.flashing = rec.flash_timestamps.len() >= TRAY_FLASH_MIN_TOGGLES;
                            rec.last_icon_empty = is_empty;
                        }
                        rec.hicon = pkt.hicon;
                    }
                }
                Some(key)
            }
            NIM_SETVERSION => {
                if let Some(k) = existing_key {
                    if let (Some(rec), Some(v)) = (self.icons.get_mut(&k), pkt.version) {
                        rec.version = if v == NOTIFYICON_VERSION_4 {
                            NOTIFYICON_VERSION_4
                        } else if v == NOTIFYICON_VERSION_3 {
                            NOTIFYICON_VERSION_3
                        } else {
                            0
                        };
                    }
                    return Some(k);
                }
                None
            }
            NIM_SETFOCUS => existing_key,
            _ => None,
        }
    }

    pub fn set_icon_png(&mut self, id: &str, png_base64: Option<String>) {
        if let Some(rec) = self.icons.get_mut(id) {
            rec.icon_png_base64 = png_base64;
        }
    }

    pub fn set_reported_rect(&mut self, id: &str, rect: RectPx) {
        if let Some(rec) = self.icons.get_mut(id) {
            rec.reported_rect = Some(rect);
        }
    }

    pub fn get(&self, id: &str) -> Option<&TrayIconRecord> {
        self.icons.get(id)
    }

    pub fn has_pid(&self, pid: u32) -> bool {
        self.icons.values().any(|r| r.owner_pid == pid)
    }

    pub fn lookup_rect(&self, q: &ParsedNotifyIconRectQuery) -> Option<RectPx> {
        let g = q.guid.as_ref().map(|x| x.to_canonical_string());
        let key = self.find_key(q.hwnd, q.uid, g.as_deref(), 0)?;
        self.icons.get(&key)?.reported_rect
    }

    pub fn prune_flashing(&mut self, now_ms: u64) {
        for rec in self.icons.values_mut() {
            while let Some(&front) = rec.flash_timestamps.front() {
                if now_ms.saturating_sub(front) > TRAY_FLASH_WINDOW_MS {
                    rec.flash_timestamps.pop_front();
                } else {
                    break;
                }
            }
            rec.flashing = rec.flash_timestamps.len() >= TRAY_FLASH_MIN_TOGGLES;
        }
    }

    pub fn remove_dead_hwnds<F: Fn(u64) -> bool>(&mut self, is_alive: F) -> bool {
        let before = self.icons.len();
        self.icons.retain(|_, r| r.hwnd == 0 || is_alive(r.hwnd));
        self.badges.retain(|&h, _| is_alive(h));
        self.progress.retain(|&h, _| is_alive(h));
        self.icons.len() != before
    }

    pub fn upsert_badge(&mut self, hwnd: u64, has_overlay: bool, description: String) {
        if !has_overlay && description.is_empty() {
            self.badges.remove(&hwnd);
        } else {
            self.badges.insert(
                hwnd,
                TaskbandBadge {
                    hwnd,
                    has_overlay,
                    description,
                },
            );
        }
    }

    pub fn upsert_progress(&mut self, hwnd: u64, state: u32, completed: u64, total: u64) {
        if state == 0 {
            self.progress.remove(&hwnd);
        } else {
            self.progress.insert(
                hwnd,
                TaskbandProgress {
                    hwnd,
                    state,
                    completed,
                    total,
                },
            );
        }
    }

    pub fn snapshot_icons(&self) -> Vec<TrayIconRecord> {
        let mut out: Vec<TrayIconRecord> = self.icons.values().cloned().collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub fn snapshot_badges(&self) -> Vec<TaskbandBadge> {
        let mut out: Vec<TaskbandBadge> = self.badges.values().cloned().collect();
        out.sort_by_key(|b| b.hwnd);
        out
    }

    pub fn snapshot_progress(&self) -> Vec<TaskbandProgress> {
        let mut out: Vec<TaskbandProgress> = self.progress.values().cloned().collect();
        out.sort_by_key(|p| p.hwnd);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put_u32(buf: &mut [u8], off: usize, val: u32) {
        buf[off..off + 4].copy_from_slice(&val.to_le_bytes());
    }

    fn put_u64(buf: &mut [u8], off: usize, val: u64) {
        buf[off..off + 8].copy_from_slice(&val.to_le_bytes());
    }

    fn put_utf16(buf: &mut [u8], off: usize, text: &str) {
        for (i, u) in text.encode_utf16().enumerate() {
            let p = off + i * 2;
            buf[p..p + 2].copy_from_slice(&u.to_le_bytes());
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_shell_tray_v32(
        msg: u32,
        cb_size: u32,
        hwnd: u32,
        uid: u32,
        flags: u32,
        cb_msg: u32,
        hicon: u32,
        tip: &str,
        guid: Option<[u8; 16]>,
        version: u32,
    ) -> Vec<u8> {
        let mut buf = vec![0u8; 8 + cb_size as usize];
        put_u32(&mut buf, 0, SHELLTRAYDATA_SIGNATURE);
        put_u32(&mut buf, 4, msg);
        let n = 8;
        put_u32(&mut buf, n, cb_size);
        put_u32(&mut buf, n + 4, hwnd);
        put_u32(&mut buf, n + 8, uid);
        put_u32(&mut buf, n + 12, flags);
        put_u32(&mut buf, n + 16, cb_msg);
        put_u32(&mut buf, n + 20, hicon);
        put_utf16(&mut buf, n + 24, tip);
        if cb_size >= 804 {
            put_u32(&mut buf, n + 800, version);
        }
        if let Some(g) = guid {
            if cb_size >= 952 {
                buf[n + 936..n + 952].copy_from_slice(&g);
            }
        }
        buf
    }

    #[allow(clippy::too_many_arguments)]
    fn build_shell_tray_v64(
        msg: u32,
        hwnd: u64,
        uid: u32,
        flags: u32,
        hicon: u64,
        tip: &str,
        guid: Option<[u8; 16]>,
        version: u32,
    ) -> Vec<u8> {
        let cb_size = 976u32;
        let mut buf = vec![0u8; 8 + cb_size as usize];
        put_u32(&mut buf, 0, SHELLTRAYDATA_SIGNATURE);
        put_u32(&mut buf, 4, msg);
        let n = 8;
        put_u32(&mut buf, n, cb_size);
        put_u64(&mut buf, n + 8, hwnd);
        put_u32(&mut buf, n + 16, uid);
        put_u32(&mut buf, n + 20, flags);
        put_u64(&mut buf, n + 32, hicon);
        put_utf16(&mut buf, n + 40, tip);
        put_u32(&mut buf, n + 816, version);
        if let Some(g) = guid {
            buf[n + 952..n + 968].copy_from_slice(&g);
        }
        buf
    }

    #[test]
    fn parses_v1_v3_v4_32bit_and_64bit_packets_without_panicking_on_malformed_input() {
        // Malformed / truncated / wrong signature
        assert!(parse_shell_tray_data(&[]).is_none());
        assert!(parse_shell_tray_data(&[0u8; 16]).is_none());
        let mut bad_sig = vec![0u8; 200];
        put_u32(&mut bad_sig, 0, 0xDEAD_BEEF);
        assert!(parse_shell_tray_data(&bad_sig).is_none());
        let mut huge_cb = vec![0u8; 64];
        put_u32(&mut huge_cb, 0, SHELLTRAYDATA_SIGNATURE);
        put_u32(&mut huge_cb, 8, 9999);
        assert!(parse_shell_tray_data(&huge_cb).is_none());

        // 32-bit V1
        let v1 = build_shell_tray_v32(NIM_ADD, 152, 0x101, 7, NIF_ICON | NIF_TIP, 0x8001, 0x55, "OldTip", None, 0);
        let p1 = parse_shell_tray_data(&v1).unwrap();
        assert_eq!(p1.message, NIM_ADD);
        assert_eq!(p1.hwnd, 0x101);
        assert_eq!(p1.uid, 7);
        assert_eq!(p1.hicon, 0x55);
        assert_eq!(p1.tip.as_deref(), Some("OldTip"));
        assert!(p1.guid.is_none());

        // 32-bit V3 with GUID and SETVERSION
        let g = [1u8, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        let v3 = build_shell_tray_v32(NIM_ADD, 952, 0x202, 1, NIF_GUID | NIF_TIP, 0, 0, "GuidApp", Some(g), 0);
        let p3 = parse_shell_tray_data(&v3).unwrap();
        assert_eq!(p3.guid, Some(TrayGuid(g)));
        assert_eq!(p3.tip.as_deref(), Some("GuidApp"));

        let v4_ver = build_shell_tray_v32(NIM_SETVERSION, 956, 0x202, 1, 0, 0, 0, "", None, NOTIFYICON_VERSION_4);
        assert_eq!(parse_shell_tray_data(&v4_ver).unwrap().version, Some(NOTIFYICON_VERSION_4));

        // 64-bit V4
        let v64 = build_shell_tray_v64(NIM_ADD, 0x1_0000_0303, 9, NIF_GUID | NIF_ICON | NIF_TIP, 0x2_0000_0404, "App64", Some(g), NOTIFYICON_VERSION_3);
        let p64 = parse_shell_tray_data(&v64).unwrap();
        assert_eq!(p64.hwnd, 0x1_0000_0303);
        assert_eq!(p64.hicon, 0x2_0000_0404);
        assert_eq!(p64.guid, Some(TrayGuid(g)));
        assert_eq!(p64.tip.as_deref(), Some("App64"));
    }

    #[test]
    fn tracks_guid_hwnd_preservation_modify_adopt_version_flashing_and_is_self() {
        let mut store = TrayIconStore::new(4242);
        let guid = [0xAAu8; 16];

        // MODIFY adopt on unknown icon with HWND
        let adopt_pkt = parse_shell_tray_data(&build_shell_tray_v32(
            NIM_MODIFY,
            952,
            0x300,
            1,
            NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_GUID,
            0x8010,
            0x11,
            "WeChat",
            Some(guid),
            0,
        ))
        .unwrap();
        let id = store
            .apply_packet(&adopt_pkt, 1000, Some(r"C:\Apps\WeChat.exe".into()), 1000)
            .unwrap();
        let rec = store.get(&id).unwrap();
        assert_eq!(rec.hwnd, 0x300);
        assert!(rec.pin_key.starts_with("guid:{AAAAAAAA-AAAA-AAAA-"));
        assert!(!rec.is_self);

        // Incremental MODIFY with hwnd == 0 preserves previous hwnd
        let inc_pkt = parse_shell_tray_data(&build_shell_tray_v32(
            NIM_MODIFY,
            952,
            0,
            1,
            NIF_TIP | NIF_GUID,
            0,
            0,
            "WeChat (3)",
            Some(guid),
            0,
        ))
        .unwrap();
        assert_eq!(store.apply_packet(&inc_pkt, 1000, None, 1100), Some(id.clone()));
        assert_eq!(store.get(&id).unwrap().hwnd, 0x300);
        assert_eq!(store.get(&id).unwrap().tip, "WeChat (3)");

        // SETVERSION v3 then v4
        let sv3 = parse_shell_tray_data(&build_shell_tray_v32(NIM_SETVERSION, 952, 0x300, 1, 0, 0, 0, "", None, NOTIFYICON_VERSION_3)).unwrap();
        store.apply_packet(&sv3, 1000, None, 1200);
        assert_eq!(store.get(&id).unwrap().version, NOTIFYICON_VERSION_3);
        let sv4 = parse_shell_tray_data(&build_shell_tray_v32(NIM_SETVERSION, 952, 0x300, 1, 0, 0, 0, "", None, NOTIFYICON_VERSION_4)).unwrap();
        store.apply_packet(&sv4, 1000, None, 1250);
        assert_eq!(store.get(&id).unwrap().version, NOTIFYICON_VERSION_4);

        // Alternating empty/non-empty icons within 2.5s trigger flashing when >= 2 toggles
        let empty = parse_shell_tray_data(&build_shell_tray_v32(NIM_MODIFY, 952, 0x300, 1, NIF_ICON, 0, 0, "", None, 0)).unwrap();
        let full = parse_shell_tray_data(&build_shell_tray_v32(NIM_MODIFY, 952, 0x300, 1, NIF_ICON, 0, 0x22, "", None, 0)).unwrap();
        store.apply_packet(&empty, 1000, None, 2000);
        assert!(!store.get(&id).unwrap().flashing);
        store.apply_packet(&full, 1000, None, 2400);
        assert!(store.get(&id).unwrap().flashing);

        // Pruning after > 2.5s clears flashing
        store.prune_flashing(5500);
        assert!(!store.get(&id).unwrap().flashing);

        // Slow alternating updates (> 2.5s apart) do not flash
        store.apply_packet(&empty, 1000, None, 9000);
        assert!(!store.get(&id).unwrap().flashing);

        // Self Electron tray icon marked is_self: true
        let self_pkt = parse_shell_tray_data(&build_shell_tray_v32(NIM_ADD, 152, 0x999, 1, NIF_TIP, 0, 0x33, "superagent", None, 0)).unwrap();
        let self_id = store.apply_packet(&self_pkt, 4242, None, 9100).unwrap();
        assert!(store.get(&self_id).unwrap().is_self);
        assert_eq!(store.get(&self_id).unwrap().pin_key, "hwnd:2457:1");

        // NIM_DELETE removes icon
        let del_pkt = parse_shell_tray_data(&build_shell_tray_v32(NIM_DELETE, 152, 0x999, 1, 0, 0, 0, "", None, 0)).unwrap();
        store.apply_packet(&del_pkt, 4242, None, 9200);
        assert!(store.get(&self_id).is_none());
    }

    #[test]
    fn parses_notify_icon_rect_queries_and_packs_negative_multi_monitor_coords() {
        let g = [9u8; 16];
        let mut wire36 = vec![0u8; 36];
        put_u32(&mut wire36, 0, SHELLTRAYDATA_SIGNATURE);
        put_u32(&mut wire36, 4, 1); // TopLeft
        put_u32(&mut wire36, 8, 32); // cbSize
        put_u32(&mut wire36, 12, 0x444);
        put_u32(&mut wire36, 16, 5);
        wire36[20..36].copy_from_slice(&g);
        let q = parse_notify_icon_rect_query(&wire36).unwrap();
        assert_eq!(q.part, TrayRectPart::TopLeft);
        assert_eq!(q.hwnd, 0x444);
        assert_eq!(q.uid, 5);
        assert_eq!(q.guid, Some(TrayGuid(g)));

        let mut wire64 = vec![0u8; 44];
        put_u32(&mut wire64, 0, SHELLTRAYDATA_SIGNATURE);
        put_u32(&mut wire64, 4, 2); // BottomRight
        put_u32(&mut wire64, 8, 40);
        put_u64(&mut wire64, 16, 0x1_0000_0555);
        put_u32(&mut wire64, 24, 11);
        wire64[28..44].copy_from_slice(&g);
        let q64 = parse_notify_icon_rect_query(&wire64).unwrap();
        assert_eq!(q64.part, TrayRectPart::BottomRight);
        assert_eq!(q64.hwnd, 0x1_0000_0555);
        assert_eq!(q64.uid, 11);

        let rect = RectPx {
            left: -1920,
            top: -120,
            right: -1896,
            bottom: -96,
        };
        let tl = pack_notify_icon_rect_lresult(rect, TrayRectPart::TopLeft);
        let br = pack_notify_icon_rect_lresult(rect, TrayRectPart::BottomRight);
        assert_eq!(unpack_notify_icon_rect_lresult(tl), (-1920, -120));
        assert_eq!(unpack_notify_icon_rect_lresult(br), (-1896, -96));

        // Bad part / short buffer return None cleanly
        let mut bad = wire36.clone();
        put_u32(&mut bad, 4, 9);
        assert!(parse_notify_icon_rect_query(&bad).is_none());
        assert!(parse_notify_icon_rect_query(&[0u8; 10]).is_none());
    }

    #[test]
    fn parses_appbar_msg_data_across_v1_v2_and_native64_layouts() {
        // 56B standard cross-bitness wire layout (cbSize = 40)
        let mut wire_v2 = vec![0u8; 56];
        put_u32(&mut wire_v2, 0, 40);
        put_u32(&mut wire_v2, 40, 7); // ABM_GETAUTOHIDEBAR
        put_u32(&mut wire_v2, 44, 0x1234_5678);
        put_u32(&mut wire_v2, 48, 4321);
        let p2 = parse_appbar_msg_data(&wire_v2).unwrap();
        assert_eq!(p2.layout, AppBarMsgLayout::WireV2);
        assert_eq!(p2.abd_len, 40);
        assert_eq!(p2.dw_message, 7);
        assert_eq!(p2.h_shared_memory, 0x1234_5678);
        assert_eq!(p2.dw_source_process_id, 4321);
        assert_eq!(p2.shared_handle_offset, 44);
        assert_eq!(p2.shared_handle_width, 4);
        assert_eq!(p2.src_pid_offset, 48);

        // 48B legacy V1 wire layout (cbSize = 36)
        let mut wire_v1 = vec![0u8; 48];
        put_u32(&mut wire_v1, 0, 36);
        put_u32(&mut wire_v1, 36, 11); // ABM_GETAUTOHIDEBAREX
        put_u32(&mut wire_v1, 40, 0xABCD_0001);
        put_u32(&mut wire_v1, 44, 2222);
        let p1 = parse_appbar_msg_data(&wire_v1).unwrap();
        assert_eq!(p1.layout, AppBarMsgLayout::WireV1);
        assert_eq!(p1.abd_len, 36);
        assert_eq!(p1.dw_message, 11);
        assert_eq!(p1.h_shared_memory, 0xABCD_0001);
        assert_eq!(p1.dw_source_process_id, 2222);

        // 72B Native64 layout (cbSize = 48)
        let mut n64 = vec![0u8; 72];
        put_u32(&mut n64, 0, 48);
        put_u32(&mut n64, 48, 5); // ABM_GETTASKBARPOS
        put_u64(&mut n64, 56, 0x1_0000_9999);
        put_u32(&mut n64, 64, 8888);
        let p64 = parse_appbar_msg_data(&n64).unwrap();
        assert_eq!(p64.layout, AppBarMsgLayout::Native64);
        assert_eq!(p64.abd_len, 48);
        assert_eq!(p64.dw_message, 5);
        assert_eq!(p64.h_shared_memory, 0x1_0000_9999);
        assert_eq!(p64.dw_source_process_id, 8888);
        assert_eq!(p64.shared_handle_offset, 56);
        assert_eq!(p64.shared_handle_width, 8);
        assert_eq!(p64.src_pid_offset, 64);

        // Invalid cbSize and truncated buffers must be rejected cleanly
        for bad_cb in [12u32, 64, 9999] {
            let mut bad = vec![0u8; 80];
            put_u32(&mut bad, 0, bad_cb);
            assert!(parse_appbar_msg_data(&bad).is_none());
        }
        assert!(parse_appbar_msg_data(&wire_v2[..51]).is_none());
        assert!(parse_appbar_msg_data(&wire_v1[..47]).is_none());
        assert!(parse_appbar_msg_data(&n64[..67]).is_none());
    }
}
