use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NetworkQuickState {
    pub wifi_available: bool,
    pub wifi_connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wifi_ssid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_percent: Option<u32>,
    pub ethernet_connected: bool,
    pub vpn_connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vpn_name: Option<String>,
    pub airplane_mode: bool,
    pub hotspot_active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BluetoothDeviceBattery {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_id: Option<String>,
    pub connected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub battery_percent: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayBrightnessInfo {
    pub id: String,
    pub name: String,
    pub is_internal: bool,
    pub current: u32,
    pub min: u32,
    pub max: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PowerQuickState {
    pub has_battery: bool,
    pub ac_online: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub battery_percent: Option<u8>,
    pub battery_saver: bool,
    pub power_mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovableDriveInfo {
    pub letter: String,
    pub root_path: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QuickSettingsSnapshot {
    pub available: bool,
    pub network: NetworkQuickState,
    pub bluetooth: Vec<BluetoothDeviceBattery>,
    pub displays: Vec<DisplayBrightnessInfo>,
    pub power: PowerQuickState,
    pub removable_drives: Vec<RemovableDriveInfo>,
}

pub trait QuickSettingsCallbacks: Send + Sync {
    fn on_quick_settings_state(&self, state: QuickSettingsSnapshot);
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};
    use windows::core::{w, BOOL, GUID, PCWSTR};
    use windows::Devices::Radios::{Radio, RadioKind, RadioState};
    use windows::Win32::Devices::DeviceAndDriverInstallation::{
        SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
        SetupDiGetDevicePropertyW, SetupDiGetDeviceRegistryPropertyW, DIGCF_ALLCLASSES,
        DIGCF_PRESENT, SPDRP_DEVICEDESC, SPDRP_FRIENDLYNAME, SP_DEVINFO_DATA,
    };
    use windows::Win32::Devices::Display::{
        DestroyPhysicalMonitors, GetMonitorBrightness, GetNumberOfPhysicalMonitorsFromHMONITOR,
        GetPhysicalMonitorsFromHMONITOR, SetMonitorBrightness, PHYSICAL_MONITOR,
    };
    use windows::Win32::Devices::Properties::{
        DEVPROPTYPE, DEVPROP_TYPE_BYTE, DEVPROP_TYPE_GUID,
    };
    use windows::Win32::Foundation::{
        CloseHandle, DEVPROPKEY, ERROR_BUFFER_OVERFLOW, GENERIC_READ, GENERIC_WRITE, HANDLE,
        INVALID_HANDLE_VALUE, LPARAM, RECT, WAIT_OBJECT_0, WIN32_ERROR,
    };
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR};
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::NetworkManagement::WiFi::{
        wlan_interface_state_connected, wlan_intf_opcode_current_connection, WlanCloseHandle,
        WlanEnumInterfaces, WlanFreeMemory, WlanOpenHandle, WlanQueryInterface,
        WLAN_CONNECTION_ATTRIBUTES, WLAN_INTERFACE_INFO_LIST,
    };
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
        FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::IO::DeviceIoControl;
    use windows::Win32::System::Ioctl::{
        FSCTL_DISMOUNT_VOLUME, FSCTL_LOCK_VOLUME, IOCTL_STORAGE_EJECT_MEDIA,
        IOCTL_STORAGE_MEDIA_REMOVAL, PREVENT_MEDIA_REMOVAL,
    };
    use windows::Win32::System::Power::{
        GetSystemPowerStatus, PowerGetActiveScheme, PowerSetActiveScheme, SYSTEM_POWER_STATUS,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ,
        REG_DWORD, REG_VALUE_TYPE,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, SetEvent, WaitForMultipleObjects,
    };

    const IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS: u32 = 0x0023_0498;
    const IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS: u32 = 0x0023_049c;
    const DRIVE_REMOVABLE: u32 = 2;
    const IF_TYPE_ETHERNET_CSMACD: u32 = 6;
    const IF_TYPE_IEEE80211: u32 = 71;
    const IF_TYPE_PPP: u32 = 23;
    const IF_TYPE_TUNNEL: u32 = 131;

    const SCHEME_BALANCED: GUID = GUID::from_u128(0x381b4222_f694_41f0_9685_ff5bb260df2e);
    const SCHEME_POWER_SAVER: GUID = GUID::from_u128(0xa1841308_3541_4fab_bc81_f71556f20b4a);
    const SCHEME_HIGH_PERF: GUID = GUID::from_u128(0x8c5e7fda_e8bf_4a96_9a85_a6e23a8c635c);

    const DEVPKEY_CONTAINER_ID: DEVPROPKEY = DEVPROPKEY {
        fmtid: GUID::from_u128(0x8c7ed206_3f8a_4827_b3ab_ae9e1faefc6c),
        pid: 2,
    };
    const DEVPKEY_BT_BATTERY: DEVPROPKEY = DEVPROPKEY {
        fmtid: GUID::from_u128(0x104ea319_6ee2_4701_bd47_8ddbf425bbe5),
        pid: 2,
    };

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct DisplayBrightnessRaw {
        uc_display_policy: u8,
        uc_ac_brightness: u8,
        uc_dc_brightness: u8,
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

    struct CoUninitGuard(bool);
    impl Drop for CoUninitGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    fn read_hklm_dword(subkey: &str, name: &str) -> Option<u32> {
        let wide_sub: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        let wide_name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let mut hkey = HKEY::default();
        if unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(wide_sub.as_ptr()), None, KEY_READ, &mut hkey) }.is_err() {
            return None;
        }
        let mut ty = REG_VALUE_TYPE::default();
        let mut val = 0u32;
        let mut len = std::mem::size_of::<u32>() as u32;
        let res = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(wide_name.as_ptr()),
                None,
                Some(&mut ty),
                Some(&mut val as *mut u32 as *mut u8),
                Some(&mut len),
            )
        };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if res.is_ok() && ty == REG_DWORD { Some(val) } else { None }
    }

    fn query_network() -> NetworkQuickState {
        let mut st = NetworkQuickState {
            airplane_mode: read_hklm_dword(
                r"SYSTEM\CurrentControlSet\Control\RadioManagement\SystemRadioState",
                "",
            )
            .unwrap_or(0)
                != 0,
            ..NetworkQuickState::default()
        };

        let mut negotiated = 0u32;
        let mut client_h = HANDLE::default();
        if unsafe { WlanOpenHandle(2, None, &mut negotiated, &mut client_h) } == 0 {
            let mut list_ptr: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
            if unsafe { WlanEnumInterfaces(client_h, None, &mut list_ptr) } == 0
                && !list_ptr.is_null()
            {
                let count = unsafe { (*list_ptr).dwNumberOfItems } as usize;
                st.wifi_available = count > 0;
                for i in 0..count {
                    let info = unsafe {
                        &*(*list_ptr).InterfaceInfo.as_ptr().add(i)
                    };
                    if info.isState == wlan_interface_state_connected {
                        let mut data_size = 0u32;
                        let mut data_ptr: *mut c_void = std::ptr::null_mut();
                        let rc = unsafe {
                            WlanQueryInterface(
                                client_h,
                                &info.InterfaceGuid,
                                wlan_intf_opcode_current_connection,
                                None,
                                &mut data_size,
                                &mut data_ptr,
                                None,
                            )
                        };
                        if rc == 0 && !data_ptr.is_null() {
                            if (data_size as usize)
                                >= std::mem::size_of::<WLAN_CONNECTION_ATTRIBUTES>()
                            {
                                let attrs =
                                    unsafe { &*(data_ptr as *const WLAN_CONNECTION_ATTRIBUTES) };
                                let ssid_len = (attrs.wlanAssociationAttributes.dot11Ssid.uSSIDLength
                                    as usize)
                                    .min(attrs.wlanAssociationAttributes.dot11Ssid.ucSSID.len());
                                let ssid = String::from_utf8_lossy(
                                    &attrs.wlanAssociationAttributes.dot11Ssid.ucSSID[..ssid_len],
                                )
                                .to_string();
                                st.wifi_connected = true;
                                st.wifi_ssid = if ssid.is_empty() { None } else { Some(ssid) };
                                st.signal_percent =
                                    Some(attrs.wlanAssociationAttributes.wlanSignalQuality);
                            }
                            unsafe { WlanFreeMemory(data_ptr) };
                            if st.wifi_connected {
                                break;
                            }
                        }
                    }
                }
                unsafe { WlanFreeMemory(list_ptr as *const c_void) };
            }
            unsafe {
                let _ = WlanCloseHandle(client_h, None);
            }
        }

        // Ethernet / VPN / Hotspot via GetAdaptersAddresses (u64-backed for 8-byte alignment).
        let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
        let mut buf_len = 16 * 1024u32;
        let mut buf = vec![0u64; (buf_len as usize).div_ceil(8)];
        let mut rc = unsafe {
            GetAdaptersAddresses(
                0,
                flags,
                None,
                Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
                &mut buf_len,
            )
        };
        if rc == ERROR_BUFFER_OVERFLOW.0 && buf_len <= 1024 * 1024 {
            buf.resize((buf_len as usize).div_ceil(8), 0);
            rc = unsafe {
                GetAdaptersAddresses(
                    0,
                    flags,
                    None,
                    Some(buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH),
                    &mut buf_len,
                )
            };
        }
        if rc == 0 {
            let mut cur = buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;
            while !cur.is_null() {
                let a = unsafe { &*cur };
                if a.OperStatus == IfOperStatusUp {
                    let desc = unsafe { a.Description.to_string().unwrap_or_default() };
                    let friendly = unsafe { a.FriendlyName.to_string().unwrap_or_default() };
                    let lower = format!("{desc} {friendly}").to_ascii_lowercase();
                    if a.IfType == IF_TYPE_IEEE80211 && lower.contains("wi-fi direct virtual") {
                        st.hotspot_active = true;
                    } else if a.IfType == IF_TYPE_PPP
                        || a.IfType == IF_TYPE_TUNNEL
                        || lower.contains("wireguard")
                        || lower.contains("tap-windows")
                        || lower.contains("wintun")
                        || lower.contains("vpn")
                    {
                        if !lower.contains("isatap") && !lower.contains("teredo") {
                            st.vpn_connected = true;
                            if st.vpn_name.is_none() && !friendly.is_empty() {
                                st.vpn_name = Some(friendly);
                            }
                        }
                    } else if a.IfType == IF_TYPE_ETHERNET_CSMACD
                        && !lower.contains("virtual")
                        && !lower.contains("vethernet")
                        && !lower.contains("vmware")
                        && !lower.contains("loopback")
                    {
                        st.ethernet_connected = true;
                    }
                }
                cur = a.Next;
            }
        }
        st
    }

    fn query_bluetooth_batteries() -> Vec<BluetoothDeviceBattery> {
        let dev_info = unsafe {
            SetupDiGetClassDevsW(None, None, None, DIGCF_ALLCLASSES | DIGCF_PRESENT)
        };
        let Ok(hinfo) = dev_info else {
            return Vec::new();
        };
        if hinfo.is_invalid() {
            return Vec::new();
        }
        struct DevInfoGuard(windows::Win32::Devices::DeviceAndDriverInstallation::HDEVINFO);
        impl Drop for DevInfoGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = SetupDiDestroyDeviceInfoList(self.0);
                }
            }
        }
        let _guard = DevInfoGuard(hinfo);

        let mut names_by_container: HashMap<String, String> = HashMap::new();
        let mut battery_by_container: HashMap<String, u8> = HashMap::new();
        let mut index = 0u32;
        loop {
            let mut data = SP_DEVINFO_DATA {
                cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
                ..Default::default()
            };
            if unsafe { SetupDiEnumDeviceInfo(hinfo, index, &mut data) }.is_err() {
                break;
            }
            index += 1;

            let mut cid_ty = DEVPROPTYPE::default();
            let mut cid_buf = [0u8; 16];
            let mut cid_req = 0u32;
            let has_cid = unsafe {
                SetupDiGetDevicePropertyW(
                    hinfo,
                    &data,
                    &DEVPKEY_CONTAINER_ID,
                    &mut cid_ty,
                    Some(&mut cid_buf),
                    Some(&mut cid_req),
                    0,
                )
            }
            .is_ok()
                && cid_ty == DEVPROP_TYPE_GUID
                && cid_req >= 16;
            if !has_cid {
                continue;
            }
            let cid = format!("{:?}", GUID::from_values(
                u32::from_le_bytes([cid_buf[0], cid_buf[1], cid_buf[2], cid_buf[3]]),
                u16::from_le_bytes([cid_buf[4], cid_buf[5]]),
                u16::from_le_bytes([cid_buf[6], cid_buf[7]]),
                [cid_buf[8], cid_buf[9], cid_buf[10], cid_buf[11], cid_buf[12], cid_buf[13], cid_buf[14], cid_buf[15]],
            ));

            let mut bat_ty = DEVPROPTYPE::default();
            let mut bat_buf = [0u8; 4];
            let mut bat_req = 0u32;
            if unsafe {
                SetupDiGetDevicePropertyW(
                    hinfo,
                    &data,
                    &DEVPKEY_BT_BATTERY,
                    &mut bat_ty,
                    Some(&mut bat_buf),
                    Some(&mut bat_req),
                    0,
                )
            }
            .is_ok()
                && bat_ty == DEVPROP_TYPE_BYTE
                && bat_req >= 1
            {
                let pct = bat_buf[0].min(100);
                battery_by_container.insert(cid.clone(), pct);
                let mut name_buf = [0u8; 512];
                let mut req = 0u32;
                let ok_name = unsafe {
                    SetupDiGetDeviceRegistryPropertyW(
                        hinfo,
                        &data,
                        SPDRP_FRIENDLYNAME,
                        None,
                        Some(&mut name_buf),
                        Some(&mut req),
                    )
                }
                .is_ok()
                    || unsafe {
                        SetupDiGetDeviceRegistryPropertyW(
                            hinfo,
                            &data,
                            SPDRP_DEVICEDESC,
                            None,
                            Some(&mut name_buf),
                            Some(&mut req),
                        )
                    }
                    .is_ok();
                if ok_name && req >= 2 {
                    let valid_len = (req as usize).min(name_buf.len());
                    let units: Vec<u16> = name_buf[..valid_len]
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
                        .collect();
                    let end = units.iter().position(|&u| u == 0).unwrap_or(units.len());
                    let label = String::from_utf16_lossy(&units[..end]).trim().to_string();
                    if !label.is_empty() {
                        names_by_container.entry(cid).or_insert(label);
                    }
                }
            }
        }

        let mut out: Vec<BluetoothDeviceBattery> = battery_by_container
            .into_iter()
            .map(|(cid, pct)| {
                let name = names_by_container
                    .remove(&cid)
                    .unwrap_or_else(|| "Bluetooth Device".to_string());
                BluetoothDeviceBattery {
                    id: cid.clone(),
                    name,
                    container_id: Some(cid),
                    connected: true,
                    battery_percent: Some(pct),
                }
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    fn query_internal_brightness() -> Option<DisplayBrightnessInfo> {
        let h = unsafe {
            CreateFileW(
                w!(r"\\.\LCD"),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
            .ok()?
        };
        if h == INVALID_HANDLE_VALUE {
            return None;
        }
        let _guard = HandleGuard(h);
        let mut raw = DisplayBrightnessRaw {
            uc_display_policy: 0,
            uc_ac_brightness: 0,
            uc_dc_brightness: 0,
        };
        let mut returned = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                h,
                IOCTL_VIDEO_QUERY_DISPLAY_BRIGHTNESS,
                None,
                0,
                Some(&mut raw as *mut _ as *mut c_void),
                std::mem::size_of::<DisplayBrightnessRaw>() as u32,
                Some(&mut returned),
                None,
            )
        };
        if ok.is_err() {
            return None;
        }
        let current = if raw.uc_display_policy == 2 {
            raw.uc_dc_brightness
        } else {
            raw.uc_ac_brightness
        };
        Some(DisplayBrightnessInfo {
            id: "internal:lcd".to_string(),
            name: "Built-in Display".to_string(),
            is_internal: true,
            current: current as u32,
            min: 0,
            max: 100,
        })
    }

    unsafe extern "system" fn collect_hmonitors(
        hmon: HMONITOR,
        _hdc: HDC,
        _rc: *mut RECT,
        data: LPARAM,
    ) -> BOOL {
        let list = &mut *(data.0 as *mut Vec<HMONITOR>);
        list.push(hmon);
        BOOL(1)
    }

    fn query_displays_brightness() -> Vec<DisplayBrightnessInfo> {
        let mut out = Vec::new();
        if let Some(lcd) = query_internal_brightness() {
            out.push(lcd);
        }
        let mut hmons: Vec<HMONITOR> = Vec::new();
        unsafe {
            let _ = EnumDisplayMonitors(
                None,
                None,
                Some(collect_hmonitors),
                LPARAM(&mut hmons as *mut _ as isize),
            );
        }
        for (mi, hmon) in hmons.into_iter().enumerate() {
            let mut count = 0u32;
            if unsafe { GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count) }.is_err()
                || count == 0
            {
                continue;
            }
            let mut mons = vec![PHYSICAL_MONITOR::default(); count as usize];
            if unsafe { GetPhysicalMonitorsFromHMONITOR(hmon, &mut mons) }.is_err() {
                continue;
            }
            for (pi, m) in mons.iter().enumerate() {
                let mut min_v = 0u32;
                let mut cur_v = 0u32;
                let mut max_v = 0u32;
                if unsafe { GetMonitorBrightness(m.hPhysicalMonitor, &mut min_v, &mut cur_v, &mut max_v) } != 0
                    && max_v > min_v
                {
                    let desc = m.szPhysicalMonitorDescription;
                    let end = desc.iter().position(|&u| u == 0).unwrap_or(desc.len());
                    let label = String::from_utf16_lossy(&desc[..end])
                        .trim()
                        .to_string();
                    out.push(DisplayBrightnessInfo {
                        id: format!("ddcci:{mi}:{pi}"),
                        name: if label.is_empty() {
                            format!("External Display {}", mi + 1)
                        } else {
                            label
                        },
                        is_internal: false,
                        current: cur_v,
                        min: min_v,
                        max: max_v,
                    });
                }
            }
            let _ = unsafe { DestroyPhysicalMonitors(&mons) };
        }
        out
    }

    pub fn set_display_brightness(monitor_id: &str, level_pct: u32) -> bool {
        let clamped = level_pct.min(100);
        if monitor_id == "internal:lcd" {
            let Ok(h) = (unsafe {
                CreateFileW(
                    w!(r"\\.\LCD"),
                    GENERIC_READ.0 | GENERIC_WRITE.0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    None,
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    None,
                )
            }) else {
                return false;
            };
            if h == INVALID_HANDLE_VALUE {
                return false;
            }
            let _guard = HandleGuard(h);
            let raw = DisplayBrightnessRaw {
                uc_display_policy: 3, // apply to both AC and DC
                uc_ac_brightness: clamped as u8,
                uc_dc_brightness: clamped as u8,
            };
            let mut returned = 0u32;
            return unsafe {
                DeviceIoControl(
                    h,
                    IOCTL_VIDEO_SET_DISPLAY_BRIGHTNESS,
                    Some(&raw as *const _ as *const c_void),
                    std::mem::size_of::<DisplayBrightnessRaw>() as u32,
                    None,
                    0,
                    Some(&mut returned),
                    None,
                )
            }
            .is_ok();
        }

        if let Some(rest) = monitor_id.strip_prefix("ddcci:") {
            let mut parts = rest.split(':');
            let (Some(mi_s), Some(pi_s)) = (parts.next(), parts.next()) else {
                return false;
            };
            let (Ok(mi), Ok(pi)) = (mi_s.parse::<usize>(), pi_s.parse::<usize>()) else {
                return false;
            };
            let mut hmons: Vec<HMONITOR> = Vec::new();
            unsafe {
                let _ = EnumDisplayMonitors(
                    None,
                    None,
                    Some(collect_hmonitors),
                    LPARAM(&mut hmons as *mut _ as isize),
                );
            }
            let Some(&hmon) = hmons.get(mi) else {
                return false;
            };
            let mut count = 0u32;
            if unsafe { GetNumberOfPhysicalMonitorsFromHMONITOR(hmon, &mut count) }.is_err()
                || count == 0
            {
                return false;
            }
            let mut mons = vec![PHYSICAL_MONITOR::default(); count as usize];
            if unsafe { GetPhysicalMonitorsFromHMONITOR(hmon, &mut mons) }.is_err() {
                return false;
            }
            let mut ok = false;
            if let Some(m) = mons.get(pi) {
                let mut min_v = 0u32;
                let mut cur_v = 0u32;
                let mut max_v = 100u32;
                if unsafe { GetMonitorBrightness(m.hPhysicalMonitor, &mut min_v, &mut cur_v, &mut max_v) } != 0
                    && max_v > min_v
                {
                    let target = min_v + ((max_v - min_v) * clamped) / 100;
                    ok = unsafe { SetMonitorBrightness(m.hPhysicalMonitor, target) } != 0;
                }
            }
            let _ = unsafe { DestroyPhysicalMonitors(&mons) };
            return ok;
        }
        false
    }

    fn query_power() -> PowerQuickState {
        let mut sps = SYSTEM_POWER_STATUS::default();
        let _ = unsafe { GetSystemPowerStatus(&mut sps) };
        let has_battery = sps.BatteryFlag != 128 && sps.BatteryFlag != 255;
        let ac_online = sps.ACLineStatus == 1;
        let battery_percent = if has_battery && sps.BatteryLifePercent <= 100 {
            Some(sps.BatteryLifePercent)
        } else {
            None
        };
        let battery_saver = (sps.SystemStatusFlag & 1) != 0;
        let mut scheme_ptr: *mut GUID = std::ptr::null_mut();
        let power_mode = if unsafe { PowerGetActiveScheme(None, &mut scheme_ptr) } == WIN32_ERROR(0)
            && !scheme_ptr.is_null()
        {
            let g = unsafe { *scheme_ptr };
            unsafe {
                let _ = windows::Win32::Foundation::LocalFree(Some(
                    windows::Win32::Foundation::HLOCAL(scheme_ptr as *mut c_void),
                ));
            }
            if g == SCHEME_POWER_SAVER {
                "power-saver"
            } else if g == SCHEME_HIGH_PERF {
                "performance"
            } else {
                "balanced"
            }
        } else {
            "balanced"
        }
        .to_string();

        PowerQuickState {
            has_battery,
            ac_online,
            battery_percent,
            battery_saver,
            power_mode,
        }
    }

    pub fn set_power_mode(mode: &str) -> bool {
        let scheme = match mode {
            "power-saver" | "saver" => SCHEME_POWER_SAVER,
            "performance" | "high" => SCHEME_HIGH_PERF,
            "balanced" => SCHEME_BALANCED,
            _ => return false,
        };
        let rc = unsafe { PowerSetActiveScheme(None, Some(&scheme)) };
        rc == WIN32_ERROR(0)
    }

    pub fn set_airplane_mode(enabled: bool) -> bool {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let _co = CoUninitGuard(hr.is_ok());
        let Ok(op) = Radio::GetRadiosAsync() else {
            return false;
        };
        let Ok(radios) = op.join() else {
            return false;
        };
        let target = if enabled { RadioState::Off } else { RadioState::On };
        let mut any = false;
        for i in 0..radios.Size().unwrap_or(0) {
            let Ok(radio) = radios.GetAt(i) else { continue };
            let kind = radio.Kind().unwrap_or(RadioKind::Other);
            if matches!(kind, RadioKind::WiFi | RadioKind::Bluetooth | RadioKind::MobileBroadband)
                && radio.SetStateAsync(target).and_then(|o| o.join()).is_ok()
            {
                any = true;
            }
        }
        any
    }

    fn query_removable_drives() -> Vec<RemovableDriveInfo> {
        let mask = unsafe { GetLogicalDrives() };
        let mut out = Vec::new();
        for i in 0..26u8 {
            if (mask & (1 << i)) == 0 {
                continue;
            }
            let letter = (b'A' + i) as char;
            let root_str = format!("{letter}:\\");
            let wide_root: Vec<u16> = root_str.encode_utf16().chain(std::iter::once(0)).collect();
            if unsafe { GetDriveTypeW(PCWSTR(wide_root.as_ptr())) } != DRIVE_REMOVABLE {
                continue;
            }
            let mut label_buf = [0u16; 128];
            let ok = unsafe {
                GetVolumeInformationW(
                    PCWSTR(wide_root.as_ptr()),
                    Some(&mut label_buf),
                    None,
                    None,
                    None,
                    None,
                )
            }
            .is_ok();
            let label = if ok {
                let end = label_buf.iter().position(|&u| u == 0).unwrap_or(label_buf.len());
                String::from_utf16_lossy(&label_buf[..end]).trim().to_string()
            } else {
                String::new()
            };
            out.push(RemovableDriveInfo {
                letter: letter.to_string(),
                root_path: root_str,
                label: if label.is_empty() {
                    format!("Removable ({letter}:)")
                } else {
                    label
                },
            });
        }
        out
    }

    pub(super) fn parse_eject_drive_letter(raw: &str) -> Option<char> {
        let s = raw.trim();
        let bytes = s.as_bytes();
        let letter = match bytes {
            [c] if c.is_ascii_alphabetic() => *c as char,
            [c, b':'] if c.is_ascii_alphabetic() => *c as char,
            [c, b':', b'\\'] if c.is_ascii_alphabetic() => *c as char,
            _ => return None,
        };
        Some(letter.to_ascii_uppercase())
    }

    pub fn eject_removable_drive(drive_letter: &str) -> bool {
        let Some(letter) = parse_eject_drive_letter(drive_letter) else {
            return false;
        };
        let sys_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
        if let Some(sys_letter) = parse_eject_drive_letter(&sys_drive) {
            if letter == sys_letter {
                return false;
            }
        }
        let root_path = format!(r"{letter}:\");
        let wide_root: Vec<u16> = root_path.encode_utf16().chain(std::iter::once(0)).collect();
        if unsafe { GetDriveTypeW(PCWSTR(wide_root.as_ptr())) } != DRIVE_REMOVABLE {
            return false;
        }
        let dev_path = format!(r"\\.\{letter}:");
        let wide: Vec<u16> = dev_path.encode_utf16().chain(std::iter::once(0)).collect();
        let h = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };
        let Ok(handle) = h else {
            return false;
        };
        if handle == INVALID_HANDLE_VALUE {
            return false;
        }
        let _guard = HandleGuard(handle);
        let mut bytes = 0u32;
        let mut locked = false;
        for attempt in 0..3 {
            if unsafe {
                DeviceIoControl(
                    handle,
                    FSCTL_LOCK_VOLUME,
                    None,
                    0,
                    None,
                    0,
                    Some(&mut bytes),
                    None,
                )
            }
            .is_ok()
            {
                locked = true;
                break;
            }
            if attempt < 2 {
                thread::sleep(std::time::Duration::from_millis(100));
            }
        }
        if !locked {
            return false;
        }
        if unsafe {
            DeviceIoControl(
                handle,
                FSCTL_DISMOUNT_VOLUME,
                None,
                0,
                None,
                0,
                Some(&mut bytes),
                None,
            )
        }
        .is_err()
        {
            return false;
        }
        unsafe {
            let prevent = PREVENT_MEDIA_REMOVAL {
                PreventMediaRemoval: false,
            };
            let _ = DeviceIoControl(
                handle,
                IOCTL_STORAGE_MEDIA_REMOVAL,
                Some(&prevent as *const _ as *const c_void),
                std::mem::size_of::<PREVENT_MEDIA_REMOVAL>() as u32,
                None,
                0,
                Some(&mut bytes),
                None,
            );
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_EJECT_MEDIA,
                None,
                0,
                None,
                0,
                Some(&mut bytes),
                None,
            )
            .is_ok()
        }
    }

    pub fn query_quick_settings() -> QuickSettingsSnapshot {
        QuickSettingsSnapshot {
            available: true,
            network: query_network(),
            bluetooth: query_bluetooth_batteries(),
            displays: query_displays_brightness(),
            power: query_power(),
            removable_drives: query_removable_drives(),
        }
    }

    struct WatcherHandle {
        stop_event: HANDLE,
        wake_event: HANDLE,
        thread: Option<JoinHandle<()>>,
    }
    unsafe impl Send for WatcherHandle {}

    pub struct QuickSettingsController {
        callbacks: Arc<dyn QuickSettingsCallbacks>,
        enabled: AtomicBool,
        watcher: Mutex<Option<WatcherHandle>>,
    }

    impl QuickSettingsController {
        pub fn new(callbacks: Arc<dyn QuickSettingsCallbacks>) -> Self {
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
                let mut g = match self.watcher.lock() {
                    Ok(g) => g,
                    Err(_) => return,
                };
                if g.is_some() {
                    return;
                }
                let Ok(stop_event) = (unsafe { CreateEventW(None, true, false, None) }) else {
                    self.enabled.store(false, Ordering::Release);
                    return;
                };
                let Ok(wake_event) = (unsafe { CreateEventW(None, false, true, None) }) else {
                    unsafe {
                        let _ = CloseHandle(stop_event);
                    }
                    self.enabled.store(false, Ordering::Release);
                    return;
                };
                let stop_addr = stop_event.0 as usize;
                let wake_addr = wake_event.0 as usize;
                let cbs = Arc::clone(&self.callbacks);
                let spawned = thread::Builder::new()
                    .name("winrt-quick-settings".into())
                    .spawn(move || {
                        let stop_h = HANDLE(stop_addr as *mut c_void);
                        let wake_h = HANDLE(wake_addr as *mut c_void);
                        let handles = [stop_h, wake_h];
                        let mut last_json = String::new();
                        loop {
                            let wait = unsafe { WaitForMultipleObjects(&handles, false, 5000) };
                            if wait == WAIT_OBJECT_0 {
                                break;
                            }
                            let snap = query_quick_settings();
                            let json = serde_json::to_string(&snap).unwrap_or_default();
                            if json != last_json {
                                last_json = json;
                                cbs.on_quick_settings_state(snap);
                            }
                        }
                    })
                    .ok();
                if let Some(t) = spawned {
                    *g = Some(WatcherHandle {
                        stop_event,
                        wake_event,
                        thread: Some(t),
                    });
                } else {
                    unsafe {
                        let _ = CloseHandle(stop_event);
                        let _ = CloseHandle(wake_event);
                    }
                    self.enabled.store(false, Ordering::Release);
                }
            } else {
                self.stop();
            }
        }
        pub fn wake(&self) {
            if let Ok(g) = self.watcher.lock() {
                if let Some(ref w) = *g {
                    unsafe {
                        let _ = SetEvent(w.wake_event);
                    }
                }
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
                    let _ = CloseHandle(w.wake_event);
                }
            }
        }
    }
    impl Drop for QuickSettingsController {
        fn drop(&mut self) {
            self.stop();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn rejects_invalid_and_system_or_fixed_drives_for_eject() {
            assert_eq!(parse_eject_drive_letter("e"), Some('E'));
            assert_eq!(parse_eject_drive_letter(" E: "), Some('E'));
            assert_eq!(parse_eject_drive_letter("F:\\"), Some('F'));
            for bad in ["", "   ", "CD", "1:", "C:\\Windows", r"\\.\C:", "C:/", "C::"] {
                assert_eq!(parse_eject_drive_letter(bad), None, "expected reject for {bad:?}");
                assert!(!eject_removable_drive(bad), "expected false for {bad:?}");
            }
            for fixed in ["C", "C:", "C:\\"] {
                assert!(!eject_removable_drive(fixed), "must never eject {fixed:?}");
            }
            if let Ok(sys) = std::env::var("SystemDrive") {
                assert!(!eject_removable_drive(&sys), "must never eject SystemDrive {sys:?}");
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    pub struct QuickSettingsController {
        enabled: AtomicBool,
    }
    impl QuickSettingsController {
        pub fn new(_callbacks: Arc<dyn QuickSettingsCallbacks>) -> Self {
            Self { enabled: AtomicBool::new(false) }
        }
        pub fn is_enabled(&self) -> bool { self.enabled.load(Ordering::Acquire) }
        pub fn set_enabled(&self, enabled: bool) { self.enabled.store(enabled, Ordering::Release); }
        pub fn wake(&self) {}
        pub fn stop(&self) { self.enabled.store(false, Ordering::Release); }
    }
    pub fn query_quick_settings() -> QuickSettingsSnapshot { QuickSettingsSnapshot::default() }
    pub fn set_display_brightness(_monitor_id: &str, _level_pct: u32) -> bool { false }
    pub fn set_power_mode(_mode: &str) -> bool { false }
    pub fn set_airplane_mode(_enabled: bool) -> bool { false }
    pub fn eject_removable_drive(_drive_letter: &str) -> bool { false }
}

pub use imp::{
    eject_removable_drive, query_quick_settings, set_airplane_mode, set_display_brightness,
    set_power_mode, QuickSettingsController,
};
