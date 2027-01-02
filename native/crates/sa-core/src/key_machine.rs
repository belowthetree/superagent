use serde::{Deserialize, Serialize};

// Win32 virtual key constants (kept local so sa-core has zero Win32 dependencies).
pub const VK_TAB: u32 = 0x09;
pub const VK_RETURN: u32 = 0x0D;
pub const VK_SHIFT: u32 = 0x10;
pub const VK_CONTROL: u32 = 0x11;
pub const VK_MENU: u32 = 0x12;
pub const VK_ESCAPE: u32 = 0x1B;
pub const VK_SPACE: u32 = 0x20;
pub const VK_END: u32 = 0x23;
pub const VK_HOME: u32 = 0x24;
pub const VK_LEFT: u32 = 0x25;
pub const VK_UP: u32 = 0x26;
pub const VK_RIGHT: u32 = 0x27;
pub const VK_DOWN: u32 = 0x28;
pub const VK_DELETE: u32 = 0x2E;
pub const VK_D: u32 = 0x44;
pub const VK_E: u32 = 0x45;
pub const VK_M: u32 = 0x4D;
pub const VK_N: u32 = 0x4E;
pub const VK_Q: u32 = 0x51;
pub const VK_S: u32 = 0x53;
pub const VK_W: u32 = 0x57;
pub const VK_LWIN: u32 = 0x5B;
pub const VK_RWIN: u32 = 0x5C;
pub const VK_LSHIFT: u32 = 0xA0;
pub const VK_RSHIFT: u32 = 0xA1;
pub const VK_LCONTROL: u32 = 0xA2;
pub const VK_RCONTROL: u32 = 0xA3;
pub const VK_LMENU: u32 = 0xA4;
pub const VK_RMENU: u32 = 0xA5;

pub const MOD_BIT_LCTRL: u8 = 0x01;
pub const MOD_BIT_RCTRL: u8 = 0x02;
pub const MOD_BIT_LSHIFT: u8 = 0x04;
pub const MOD_BIT_RSHIFT: u8 = 0x08;
pub const MOD_BIT_LALT: u8 = 0x10;
pub const MOD_BIT_RALT: u8 = 0x20;
pub const MOD_BIT_LWIN: u8 = 0x40;
pub const MOD_BIT_RWIN: u8 = 0x80;

const fn default_start_menu_takeover() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyHookConfig {
    #[serde(default)]
    pub alt_tab_enabled: bool,
    #[serde(default)]
    pub win_d_enabled: bool,
    #[serde(default)]
    pub win_e_enabled: bool,
    #[serde(default)]
    pub win_s_enabled: bool,
    #[serde(default)]
    pub win_w_enabled: bool,
    #[serde(default)]
    pub win_q_enabled: bool,
    #[serde(default)]
    pub win_tap_enabled: bool,
    #[serde(default)]
    pub tiling_win_enabled: bool,
    #[serde(default)]
    pub win_arrow_enabled: bool,
    #[serde(default = "default_start_menu_takeover")]
    pub start_menu_takeover: bool,
    #[serde(default)]
    pub win_arrow_horizontal_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyInput {
    pub vk_code: u32,
    pub is_down: bool,
    pub is_up: bool,
    pub alt_down_flag: bool,
    pub injected: bool,
    pub mouse_button_down: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct OsModSnapshot {
    pub ctrl_down: bool,
    pub shift_down: bool,
    pub alt_down: bool,
    pub win_down: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyHookEvent {
    AltTab { shift: bool },
    CtrlAltTab { shift: bool },
    AltRelease,
    Confirm,
    CloseSelected,
    Cancel,
    NavLeft,
    NavRight,
    NavUp,
    NavDown,
    NavHome,
    NavEnd,
    WinD,
    WinE,
    WinS,
    WinW,
    WinQ,
    WinArrowLeft,
    WinArrowRight,
    WinArrowUp,
    WinArrowDown,
    CtrlWinArrowLeft,
    CtrlWinArrowRight,
    CtrlWinArrowUp,
    CtrlWinArrowDown,
    ShiftWinArrowLeft,
    ShiftWinArrowRight,
    WinN,
    WinM,
    AltSpace,
    WinTap,
}

impl KeyHookEvent {
    pub fn to_json_value(self) -> serde_json::Value {
        match self {
            Self::AltTab { shift } => serde_json::json!({ "type": "alt-tab", "shift": shift }),
            Self::CtrlAltTab { shift } => {
                serde_json::json!({ "type": "ctrl-alt-tab", "shift": shift })
            }
            Self::AltRelease => serde_json::json!({ "type": "alt-release" }),
            Self::Confirm => serde_json::json!({ "type": "confirm" }),
            Self::CloseSelected => serde_json::json!({ "type": "close-selected" }),
            Self::Cancel => serde_json::json!({ "type": "cancel" }),
            Self::NavLeft => serde_json::json!({ "type": "nav", "dir": "left" }),
            Self::NavRight => serde_json::json!({ "type": "nav", "dir": "right" }),
            Self::NavUp => serde_json::json!({ "type": "nav", "dir": "up" }),
            Self::NavDown => serde_json::json!({ "type": "nav", "dir": "down" }),
            Self::NavHome => serde_json::json!({ "type": "nav", "dir": "home" }),
            Self::NavEnd => serde_json::json!({ "type": "nav", "dir": "end" }),
            Self::WinD => serde_json::json!({ "type": "win-d" }),
            Self::WinE => serde_json::json!({ "type": "win-e" }),
            Self::WinS => serde_json::json!({ "type": "win-s" }),
            Self::WinW => serde_json::json!({ "type": "win-w" }),
            Self::WinQ => serde_json::json!({ "type": "win-q" }),
            Self::WinArrowLeft => serde_json::json!({ "type": "win-arrow", "dir": "l" }),
            Self::WinArrowRight => serde_json::json!({ "type": "win-arrow", "dir": "r" }),
            Self::WinArrowUp => serde_json::json!({ "type": "win-arrow", "dir": "u" }),
            Self::WinArrowDown => serde_json::json!({ "type": "win-arrow", "dir": "d" }),
            Self::CtrlWinArrowLeft => serde_json::json!({ "type": "ctrl-win-arrow", "dir": "l" }),
            Self::CtrlWinArrowRight => serde_json::json!({ "type": "ctrl-win-arrow", "dir": "r" }),
            Self::CtrlWinArrowUp => serde_json::json!({ "type": "ctrl-win-arrow", "dir": "u" }),
            Self::CtrlWinArrowDown => serde_json::json!({ "type": "ctrl-win-arrow", "dir": "d" }),
            Self::ShiftWinArrowLeft => {
                serde_json::json!({ "type": "shift-win-arrow", "dir": "l" })
            }
            Self::ShiftWinArrowRight => {
                serde_json::json!({ "type": "shift-win-arrow", "dir": "r" })
            }
            Self::WinN => serde_json::json!({ "type": "win-n" }),
            Self::WinM => serde_json::json!({ "type": "win-m" }),
            Self::AltSpace => serde_json::json!({ "type": "alt-space" }),
            Self::WinTap => serde_json::json!({ "type": "win-tap" }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct KeyDecision {
    pub swallow: bool,
    pub suppress_modifier_tap: bool,
    pub event: Option<KeyHookEvent>,
}

impl KeyDecision {
    #[inline]
    pub const fn pass() -> Self {
        Self {
            swallow: false,
            suppress_modifier_tap: false,
            event: None,
        }
    }

    #[inline]
    const fn swallow_only() -> Self {
        Self {
            swallow: true,
            suppress_modifier_tap: false,
            event: None,
        }
    }
}

#[inline]
pub const fn modifier_bit_for_vk(vk: u32) -> u8 {
    match vk {
        VK_LCONTROL => MOD_BIT_LCTRL,
        VK_RCONTROL => MOD_BIT_RCTRL,
        VK_CONTROL => MOD_BIT_LCTRL | MOD_BIT_RCTRL,
        VK_LSHIFT => MOD_BIT_LSHIFT,
        VK_RSHIFT => MOD_BIT_RSHIFT,
        VK_SHIFT => MOD_BIT_LSHIFT | MOD_BIT_RSHIFT,
        VK_LMENU => MOD_BIT_LALT,
        VK_RMENU => MOD_BIT_RALT,
        VK_MENU => MOD_BIT_LALT | MOD_BIT_RALT,
        VK_LWIN => MOD_BIT_LWIN,
        VK_RWIN => MOD_BIT_RWIN,
        _ => 0,
    }
}

#[inline]
const fn is_win_key(vk: u32) -> bool {
    vk == VK_LWIN || vk == VK_RWIN
}

#[inline]
const fn is_alt_key(vk: u32) -> bool {
    vk == VK_LMENU || vk == VK_RMENU || vk == VK_MENU
}

/// Zero-heap-allocation keyboard state machine mirroring key-hook.c plus deaf-mode fallback.
#[derive(Debug, Clone, Default)]
pub struct KeyMachine {
    config: KeyHookConfig,
    mod_mask: u8,
    alt_tab_active: bool,
    win_key_down: bool,
    win_combo_used: bool,
    win_down_swallowed: bool,
    deaf_mode: bool,

    win_d_swallowed: bool,
    win_e_swallowed: bool,
    win_s_swallowed: bool,
    win_w_swallowed: bool,
    win_q_swallowed: bool,
    win_n_swallowed: bool,
    win_m_swallowed: bool,
    alt_space_swallowed: bool,
    tiling_alt_tab_swallowed: bool,
    win_arrow_swallowed: [bool; 4],
}

impl KeyMachine {
    pub const fn new(config: KeyHookConfig) -> Self {
        Self {
            config,
            mod_mask: 0,
            alt_tab_active: false,
            win_key_down: false,
            win_combo_used: false,
            win_down_swallowed: false,
            deaf_mode: false,
            win_d_swallowed: false,
            win_e_swallowed: false,
            win_s_swallowed: false,
            win_w_swallowed: false,
            win_q_swallowed: false,
            win_n_swallowed: false,
            win_m_swallowed: false,
            alt_space_swallowed: false,
            tiling_alt_tab_swallowed: false,
            win_arrow_swallowed: [false; 4],
        }
    }

    #[inline]
    pub const fn config(&self) -> KeyHookConfig {
        self.config
    }

    pub fn set_config(&mut self, config: KeyHookConfig) {
        if !config.alt_tab_enabled {
            self.alt_tab_active = false;
        }
        if !config.win_d_enabled {
            self.win_d_swallowed = false;
        }
        if !config.win_e_enabled {
            self.win_e_swallowed = false;
        }
        if !config.win_s_enabled {
            self.win_s_swallowed = false;
        }
        if !config.win_w_enabled {
            self.win_w_swallowed = false;
        }
        if !config.win_q_enabled {
            self.win_q_swallowed = false;
        }
        if !config.tiling_win_enabled {
            self.win_n_swallowed = false;
            self.win_m_swallowed = false;
            self.tiling_alt_tab_swallowed = false;
        }
        self.config = config;
    }

    pub fn reset_alt_tab_session(&mut self) {
        self.alt_tab_active = false;
    }

    pub fn seed_modifier_mask(&mut self, mask: u8) {
        self.mod_mask = mask;
    }

    #[inline]
    pub const fn mod_mask(&self) -> u8 {
        self.mod_mask
    }

    #[inline]
    pub const fn is_alt_tab_active(&self) -> bool {
        self.alt_tab_active
    }

    /// Called when SendInput(VK_NONAME) is rejected (games/anti-cheat).
    pub fn mark_send_input_blocked(&mut self) {
        self.deaf_mode = true;
    }

    pub fn clear_deaf_mode(&mut self) {
        self.deaf_mode = false;
    }

    #[inline]
    pub const fn is_deaf(&self) -> bool {
        self.deaf_mode
    }

    #[inline]
    pub const fn has_any_swallowed_key(&self) -> bool {
        self.win_d_swallowed
            || self.win_e_swallowed
            || self.win_s_swallowed
            || self.win_w_swallowed
            || self.win_q_swallowed
            || self.win_n_swallowed
            || self.win_m_swallowed
            || self.alt_space_swallowed
            || self.tiling_alt_tab_swallowed
            || self.win_down_swallowed
            || self.win_arrow_swallowed[0]
            || self.win_arrow_swallowed[1]
            || self.win_arrow_swallowed[2]
            || self.win_arrow_swallowed[3]
    }

    /// Fast zero-syscall check: plain non-modifier typing passes straight through.
    #[inline]
    pub const fn can_fast_pass(&self, vk_code: u32, alt_down_flag: bool) -> bool {
        modifier_bit_for_vk(vk_code) == 0
            && !alt_down_flag
            && self.mod_mask == 0
            && !self.win_key_down
            && !self.alt_tab_active
            && !self.has_any_swallowed_key()
    }

    #[inline]
    fn clear_win_swallowed(&mut self) {
        self.win_d_swallowed = false;
        self.win_e_swallowed = false;
        self.win_s_swallowed = false;
        self.win_w_swallowed = false;
        self.win_q_swallowed = false;
        self.win_n_swallowed = false;
        self.win_m_swallowed = false;
        self.win_arrow_swallowed = [false; 4];
    }

    #[inline]
    fn suppress_flag(&self) -> bool {
        !self.deaf_mode
    }

    #[inline]
    fn has_any_win_hotkey(&self) -> bool {
        self.config.win_tap_enabled
            || self.config.win_d_enabled
            || self.config.win_e_enabled
            || self.config.win_s_enabled
            || self.config.win_w_enabled
            || self.config.win_q_enabled
            || self.config.win_arrow_enabled
            || self.config.tiling_win_enabled
    }

    pub fn process_key(&mut self, input: KeyInput, os_mods: Option<OsModSnapshot>) -> KeyDecision {
        if input.injected {
            return KeyDecision::pass();
        }

        let mod_bit = modifier_bit_for_vk(input.vk_code);
        if mod_bit != 0 {
            if input.is_down {
                self.mod_mask |= mod_bit;
            } else if input.is_up {
                self.mod_mask &= !mod_bit;
            }
        }

        if os_mods.is_none() && self.can_fast_pass(input.vk_code, input.alt_down_flag) {
            return KeyDecision::pass();
        }

        let (ctrl_down, shift_down, alt_down, win_down) = match os_mods {
            Some(snap) => {
                // Self-heal modifier bitmap after UAC / Win+L swallowed key-ups.
                if !snap.ctrl_down && !(input.is_down && (mod_bit & (MOD_BIT_LCTRL | MOD_BIT_RCTRL)) != 0) {
                    self.mod_mask &= !(MOD_BIT_LCTRL | MOD_BIT_RCTRL);
                }
                if !snap.shift_down && !(input.is_down && (mod_bit & (MOD_BIT_LSHIFT | MOD_BIT_RSHIFT)) != 0) {
                    self.mod_mask &= !(MOD_BIT_LSHIFT | MOD_BIT_RSHIFT);
                }
                let alt = input.alt_down_flag || snap.alt_down;
                if !alt && !(input.is_down && (mod_bit & (MOD_BIT_LALT | MOD_BIT_RALT)) != 0) {
                    self.mod_mask &= !(MOD_BIT_LALT | MOD_BIT_RALT);
                }
                let win = snap.win_down
                    || self.win_down_swallowed
                    || (input.is_down && is_win_key(input.vk_code));
                if !win && !(input.is_down && (mod_bit & (MOD_BIT_LWIN | MOD_BIT_RWIN)) != 0) {
                    self.mod_mask &= !(MOD_BIT_LWIN | MOD_BIT_RWIN);
                }
                (snap.ctrl_down, snap.shift_down, alt, win)
            }
            None => (
                (self.mod_mask & (MOD_BIT_LCTRL | MOD_BIT_RCTRL)) != 0,
                (self.mod_mask & (MOD_BIT_LSHIFT | MOD_BIT_RSHIFT)) != 0,
                input.alt_down_flag || (self.mod_mask & (MOD_BIT_LALT | MOD_BIT_RALT)) != 0,
                (self.mod_mask & (MOD_BIT_LWIN | MOD_BIT_RWIN)) != 0 || self.win_down_swallowed,
            ),
        };

        let win_key = is_win_key(input.vk_code);
        if !win_down && !win_key {
            self.win_key_down = false;
            self.win_combo_used = false;
            self.win_down_swallowed = false;
            if !input.is_up {
                self.clear_win_swallowed();
            }
        }
        let mut swallow_win_down = false;
        if win_key && input.is_down {
            if !self.win_key_down {
                self.win_key_down = true;
                self.win_combo_used = ctrl_down || alt_down || shift_down;
            }
            if self.deaf_mode && self.has_any_win_hotkey() && !ctrl_down && !alt_down && !shift_down {
                self.win_down_swallowed = true;
                swallow_win_down = true;
            }
        } else if !win_key && input.is_down && (self.win_key_down || win_down) {
            self.win_combo_used = true;
        }

        // Win+D
        if self.config.win_d_enabled {
            if input.vk_code == VK_D {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_d_swallowed {
                        self.win_d_swallowed = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinD),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_d_swallowed {
                    self.win_d_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && win_key {
                self.win_d_swallowed = false;
            }
        }

        // Win+E
        if self.config.win_e_enabled {
            if input.vk_code == VK_E {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_e_swallowed {
                        self.win_e_swallowed = true;
                        self.win_combo_used = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinE),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_e_swallowed {
                    self.win_e_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && win_key {
                self.win_e_swallowed = false;
            }
        }

        // Win+S (preserve Win+Shift+S for system screenshot)
        if self.config.win_s_enabled {
            if input.vk_code == VK_S {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_s_swallowed {
                        self.win_s_swallowed = true;
                        self.win_combo_used = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinS),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_s_swallowed {
                    self.win_s_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && win_key {
                self.win_s_swallowed = false;
            }
        }

        // Win+W
        if self.config.win_w_enabled {
            if input.vk_code == VK_W {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_w_swallowed {
                        self.win_w_swallowed = true;
                        self.win_combo_used = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinW),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_w_swallowed {
                    self.win_w_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && win_key {
                self.win_w_swallowed = false;
            }
        }

        // Win+Q (cycle current window to stack bottom; skip while Alt+Tab switcher is active)
        if self.config.win_q_enabled && !self.alt_tab_active {
            if input.vk_code == VK_Q {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_q_swallowed {
                        self.win_q_swallowed = true;
                        self.win_combo_used = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinQ),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_q_swallowed {
                    self.win_q_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && win_key {
                self.win_q_swallowed = false;
            }
        }

        // Alt+Space (skip while Alt+Tab switcher is active, where Space confirms)
        if !self.alt_tab_active {
            if input.vk_code == VK_SPACE {
                if input.is_down && alt_down && !win_down && !ctrl_down && !shift_down {
                    if !self.alt_space_swallowed {
                        self.alt_space_swallowed = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::AltSpace),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.alt_space_swallowed {
                    self.alt_space_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && is_alt_key(input.vk_code) {
                self.alt_space_swallowed = false;
            }
        }

        // Win+Arrow / Ctrl+Win+Arrow / Shift+Win+Left/Right
        // Always drain in-flight swallowed arrow repeats/releases even if the config was
        // disabled or narrowed to horizontal-only while the key was still held down.
        let arrow = match input.vk_code {
            VK_LEFT => Some((0usize, KeyHookEvent::WinArrowLeft, KeyHookEvent::CtrlWinArrowLeft, Some(KeyHookEvent::ShiftWinArrowLeft))),
            VK_RIGHT => Some((1, KeyHookEvent::WinArrowRight, KeyHookEvent::CtrlWinArrowRight, Some(KeyHookEvent::ShiftWinArrowRight))),
            VK_UP => Some((2, KeyHookEvent::WinArrowUp, KeyHookEvent::CtrlWinArrowUp, None)),
            VK_DOWN => Some((3, KeyHookEvent::WinArrowDown, KeyHookEvent::CtrlWinArrowDown, None)),
            _ => None,
        };
        if let Some((idx, focus_ev, move_ev, shift_move_ev)) = arrow {
            if self.win_arrow_swallowed[idx] {
                if input.is_up {
                    self.win_arrow_swallowed[idx] = false;
                    return KeyDecision::swallow_only();
                }
                if input.is_down {
                    return KeyDecision::swallow_only();
                }
            }
            if self.config.win_arrow_enabled {
                let horiz_only = self.config.win_arrow_horizontal_only;
                if !horiz_only || idx <= 1 {
                    if input.is_down
                        && win_down
                        && !alt_down
                        && !shift_down
                        && (!horiz_only || !ctrl_down)
                    {
                        self.win_arrow_swallowed[idx] = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(if ctrl_down { move_ev } else { focus_ev }),
                        };
                    }
                    if !horiz_only
                        && input.is_down
                        && win_down
                        && shift_down
                        && !ctrl_down
                        && !alt_down
                    {
                        if let Some(ev) = shift_move_ev {
                            self.win_arrow_swallowed[idx] = true;
                            return KeyDecision {
                                swallow: true,
                                suppress_modifier_tap: self.suppress_flag(),
                                event: Some(ev),
                            };
                        }
                    }
                }
            }
        }

        // Tiling-only Win+N / Win+M and Alt+Tab suppression
        if self.config.tiling_win_enabled {
            if input.vk_code == VK_TAB {
                if input.is_down && alt_down && !win_down {
                    if !self.tiling_alt_tab_swallowed {
                        self.tiling_alt_tab_swallowed = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: None,
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.tiling_alt_tab_swallowed {
                    self.tiling_alt_tab_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && is_alt_key(input.vk_code) {
                self.tiling_alt_tab_swallowed = false;
            }
            if input.vk_code == VK_N {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_n_swallowed {
                        self.win_n_swallowed = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinN),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_n_swallowed {
                    self.win_n_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.vk_code == VK_M {
                if input.is_down && win_down && !ctrl_down && !alt_down && !shift_down {
                    if !self.win_m_swallowed {
                        self.win_m_swallowed = true;
                        return KeyDecision {
                            swallow: true,
                            suppress_modifier_tap: self.suppress_flag(),
                            event: Some(KeyHookEvent::WinM),
                        };
                    }
                    return KeyDecision::swallow_only();
                }
                if input.is_up && self.win_m_swallowed {
                    self.win_m_swallowed = false;
                    return KeyDecision::swallow_only();
                }
            }
            if input.is_up && win_key {
                self.win_n_swallowed = false;
                self.win_m_swallowed = false;
            }
        }

        // In deaf mode, do not swallow unhandled Win+<key> combos (e.g. Win+R / Win+L / Win+V / Win+Shift+S).
        if self.deaf_mode && self.win_down_swallowed && input.is_down && !win_key && mod_bit == 0 {
            self.win_down_swallowed = false;
            self.win_combo_used = true;
            return KeyDecision::pass();
        }

        // Solo Win tap release
        if input.is_up && win_key {
            self.clear_win_swallowed();
            let was_down = self.win_key_down;
            let combo_used = self.win_combo_used;
            let was_swallowed = self.win_down_swallowed;
            self.win_key_down = false;
            self.win_combo_used = false;
            self.win_down_swallowed = false;
            if was_down
                && !combo_used
                && !input.mouse_button_down
                && !ctrl_down
                && !alt_down
                && !shift_down
                && self.config.win_tap_enabled
            {
                return KeyDecision {
                    swallow: was_swallowed,
                    suppress_modifier_tap: self.suppress_flag(),
                    event: Some(KeyHookEvent::WinTap),
                };
            }
            if was_swallowed {
                return KeyDecision::swallow_only();
            }
        }

        if swallow_win_down {
            return KeyDecision::swallow_only();
        }

        if !self.config.alt_tab_enabled {
            return KeyDecision::pass();
        }

        // Stuck-Alt recovery
        if self.alt_tab_active && !input.is_up && !alt_down {
            self.alt_tab_active = false;
            return KeyDecision {
                swallow: false,
                suppress_modifier_tap: false,
                event: Some(KeyHookEvent::AltRelease),
            };
        }

        // Ctrl+Alt+Tab (sticky switcher)
        if input.vk_code == VK_TAB && alt_down && ctrl_down && !win_down {
            if input.is_down {
                return KeyDecision {
                    swallow: true,
                    suppress_modifier_tap: self.suppress_flag(),
                    event: Some(KeyHookEvent::CtrlAltTab { shift: shift_down }),
                };
            }
            if input.is_up {
                return KeyDecision::swallow_only();
            }
        }

        // Alt+Tab (hold switcher)
        if input.vk_code == VK_TAB && alt_down && !ctrl_down && !win_down {
            if input.is_down {
                let first = !self.alt_tab_active;
                self.alt_tab_active = true;
                return KeyDecision {
                    swallow: true,
                    suppress_modifier_tap: first && self.suppress_flag(),
                    event: Some(KeyHookEvent::AltTab { shift: shift_down }),
                };
            }
            if input.is_up && self.alt_tab_active {
                return KeyDecision::swallow_only();
            }
        }

        if self.alt_tab_active {
            if input.is_up && input.vk_code == VK_TAB {
                return KeyDecision::swallow_only();
            }
            if input.is_down && !ctrl_down {
                let ev = match input.vk_code {
                    VK_LEFT => Some(KeyHookEvent::NavLeft),
                    VK_RIGHT => Some(KeyHookEvent::NavRight),
                    VK_UP => Some(KeyHookEvent::NavUp),
                    VK_DOWN => Some(KeyHookEvent::NavDown),
                    VK_HOME => Some(KeyHookEvent::NavHome),
                    VK_END => Some(KeyHookEvent::NavEnd),
                    VK_RETURN | VK_SPACE => {
                        self.alt_tab_active = false;
                        Some(KeyHookEvent::Confirm)
                    }
                    VK_DELETE | VK_W | VK_Q => Some(KeyHookEvent::CloseSelected),
                    VK_ESCAPE => {
                        self.alt_tab_active = false;
                        Some(KeyHookEvent::Cancel)
                    }
                    _ => None,
                };
                if let Some(event) = ev {
                    return KeyDecision {
                        swallow: true,
                        suppress_modifier_tap: false,
                        event: Some(event),
                    };
                }
            }
            if input.is_up && is_alt_key(input.vk_code) {
                self.alt_tab_active = false;
                return KeyDecision {
                    swallow: false,
                    suppress_modifier_tap: false,
                    event: Some(KeyHookEvent::AltRelease),
                };
            }
        }

        KeyDecision::pass()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn down(vk: u32) -> KeyInput {
        KeyInput {
            vk_code: vk,
            is_down: true,
            is_up: false,
            alt_down_flag: false,
            injected: false,
            mouse_button_down: false,
        }
    }

    fn up(vk: u32) -> KeyInput {
        KeyInput {
            vk_code: vk,
            is_down: false,
            is_up: true,
            alt_down_flag: false,
            injected: false,
            mouse_button_down: false,
        }
    }

    fn mods(ctrl: bool, shift: bool, alt: bool, win: bool) -> OsModSnapshot {
        OsModSnapshot {
            ctrl_down: ctrl,
            shift_down: shift,
            alt_down: alt,
            win_down: win,
        }
    }

    #[test]
    fn fast_passes_plain_typing() {
        let mut km = KeyMachine::new(KeyHookConfig {
            alt_tab_enabled: true,
            win_tap_enabled: true,
            ..Default::default()
        });
        assert!(km.can_fast_pass(0x41, false));
        let d = km.process_key(down(0x41), None);
        assert_eq!(d, KeyDecision::pass());
    }

    #[test]
    fn emits_win_tap_only_when_solo() {
        let mut km = KeyMachine::new(KeyHookConfig {
            win_tap_enabled: true,
            ..Default::default()
        });
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let rel = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        assert_eq!(rel.event, Some(KeyHookEvent::WinTap));
        assert!(rel.suppress_modifier_tap);

        // Combo cancels WinTap
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        km.process_key(down(0x52), Some(mods(false, false, false, true))); // Win+R
        let rel2 = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        assert_eq!(rel2.event, None);

        // Mouse down cancels WinTap
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let mut m_up = up(VK_LWIN);
        m_up.mouse_button_down = true;
        let rel3 = km.process_key(m_up, Some(mods(false, false, false, false)));
        assert_eq!(rel3.event, None);
    }

    #[test]
    fn symmetric_swallow_and_alt_tab_lifecycle() {
        let mut km = KeyMachine::new(KeyHookConfig {
            alt_tab_enabled: true,
            win_d_enabled: true,
            ..Default::default()
        });
        let wd_down = km.process_key(down(VK_D), Some(mods(false, false, false, true)));
        assert!(wd_down.swallow);
        assert_eq!(wd_down.event, Some(KeyHookEvent::WinD));
        let wd_up = km.process_key(up(VK_D), Some(mods(false, false, false, true)));
        assert!(wd_up.swallow);
        assert_eq!(wd_up.event, None);

        let mut tab_down = down(VK_TAB);
        tab_down.alt_down_flag = true;
        let at1 = km.process_key(tab_down, Some(mods(false, false, true, false)));
        assert!(at1.swallow);
        assert!(at1.suppress_modifier_tap);
        assert_eq!(at1.event, Some(KeyHookEvent::AltTab { shift: false }));

        let nav = km.process_key(down(VK_RIGHT), Some(mods(false, false, true, false)));
        assert_eq!(nav.event, Some(KeyHookEvent::NavRight));

        let alt_rel = km.process_key(up(VK_LMENU), Some(mods(false, false, false, false)));
        assert_eq!(alt_rel.event, Some(KeyHookEvent::AltRelease));
        assert!(!km.is_alt_tab_active());
    }

    #[test]
    fn deaf_mode_swallows_win_without_send_input() {
        let mut km = KeyMachine::new(KeyHookConfig {
            win_tap_enabled: true,
            win_d_enabled: true,
            ..Default::default()
        });
        km.mark_send_input_blocked();
        assert!(km.is_deaf());

        let w_down = km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        assert!(w_down.swallow);
        assert!(!w_down.suppress_modifier_tap);

        let w_up = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        assert!(w_up.swallow);
        assert!(!w_up.suppress_modifier_tap);
        assert_eq!(w_up.event, Some(KeyHookEvent::WinTap));

        // Handled Win+D still fires in deaf mode.
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let wd = km.process_key(down(VK_D), Some(mods(false, false, false, true)));
        assert!(wd.swallow);
        assert_eq!(wd.event, Some(KeyHookEvent::WinD));
        let _ = km.process_key(up(VK_D), Some(mods(false, false, false, true)));
        let _ = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));

        // Unhandled Win+R / Win+L / Win+V / Win+Shift+S pass through and clear win_down_swallowed.
        for (vk, shift) in [(0x52u32, false), (0x4C, false), (0x56, false), (VK_S, true)] {
            km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
            let combo = km.process_key(down(vk), Some(mods(false, shift, false, true)));
            assert!(!combo.swallow, "expected vk={vk:#x} shift={shift} to pass through in deaf mode");
            assert_eq!(combo.event, None);
            let rel = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
            assert!(!rel.swallow);
            assert_eq!(rel.event, None);
        }

        km.clear_deaf_mode();
        assert!(!km.is_deaf());
        let w_down2 = km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        assert!(!w_down2.swallow);
    }

    #[test]
    fn self_heals_stuck_alt_after_lock_screen() {
        let mut km = KeyMachine::new(KeyHookConfig {
            alt_tab_enabled: true,
            ..Default::default()
        });
        let mut tab_down = down(VK_TAB);
        tab_down.alt_down_flag = true;
        km.process_key(tab_down, Some(mods(false, false, true, false)));
        assert!(km.is_alt_tab_active());

        // OS reports Alt is no longer held when another key arrives
        let recovery = km.process_key(down(0x41), Some(mods(false, false, false, false)));
        assert_eq!(recovery.event, Some(KeyHookEvent::AltRelease));
        assert!(!km.is_alt_tab_active());
    }

    #[test]
    fn win_q_emits_and_preserves_alt_tab_q() {
        let mut km = KeyMachine::new(KeyHookConfig {
            alt_tab_enabled: true,
            win_tap_enabled: true,
            win_q_enabled: true,
            ..Default::default()
        });
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let q_down = km.process_key(down(VK_Q), Some(mods(false, false, false, true)));
        assert!(q_down.swallow);
        assert!(q_down.suppress_modifier_tap);
        assert_eq!(q_down.event, Some(KeyHookEvent::WinQ));
        assert_eq!(q_down.event.unwrap().to_json_value(), serde_json::json!({ "type": "win-q" }));

        let q_repeat = km.process_key(down(VK_Q), Some(mods(false, false, false, true)));
        assert!(q_repeat.swallow);
        assert_eq!(q_repeat.event, None);

        let q_up = km.process_key(up(VK_Q), Some(mods(false, false, false, true)));
        assert!(q_up.swallow);
        assert_eq!(q_up.event, None);

        let win_up = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        assert_eq!(win_up.event, None);

        // Shift+Win+Q must pass through.
        km.process_key(down(VK_LWIN), Some(mods(false, true, false, true)));
        let sq = km.process_key(down(VK_Q), Some(mods(false, true, false, true)));
        assert!(!sq.swallow);
        assert_eq!(sq.event, None);
        km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));

        // Alt+Tab + Q still maps to CloseSelected.
        let mut tab_down = down(VK_TAB);
        tab_down.alt_down_flag = true;
        km.process_key(tab_down, Some(mods(false, false, true, false)));
        assert!(km.is_alt_tab_active());
        let close = km.process_key(down(VK_Q), Some(mods(false, false, true, false)));
        assert!(close.swallow);
        assert_eq!(close.event, Some(KeyHookEvent::CloseSelected));
    }

    #[test]
    fn swallowed_win_down_keeps_combo_alive_if_deaf_mode_clears() {
        let mut km = KeyMachine::new(KeyHookConfig {
            win_s_enabled: true,
            win_tap_enabled: true,
            ..Default::default()
        });
        km.mark_send_input_blocked();
        let win_down = km.process_key(down(VK_LWIN), Some(mods(false, false, false, false)));
        assert!(win_down.swallow);

        // If deaf_mode turns off while Win is still physically held and swallowed,
        // OS snapshot reports win_down = false, yet Win+S must still trigger.
        km.clear_deaf_mode();
        let s_down = km.process_key(down(VK_S), Some(mods(false, false, false, false)));
        assert!(s_down.swallow);
        assert_eq!(s_down.event, Some(KeyHookEvent::WinS));
    }

    #[test]
    fn win_arrow_horizontal_only_intercepts_bare_left_right_and_passes_vertical_and_modified() {
        let mut km = KeyMachine::new(KeyHookConfig {
            win_arrow_enabled: true,
            win_arrow_horizontal_only: true,
            ..Default::default()
        });

        // Bare Win+Left and Win+Right are intercepted with symmetric release swallowing.
        for (vk, expected) in [
            (VK_LEFT, KeyHookEvent::WinArrowLeft),
            (VK_RIGHT, KeyHookEvent::WinArrowRight),
        ] {
            km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
            let d = km.process_key(down(vk), Some(mods(false, false, false, true)));
            assert!(d.swallow);
            assert!(d.suppress_modifier_tap);
            assert_eq!(d.event, Some(expected));

            let u = km.process_key(up(vk), Some(mods(false, false, false, true)));
            assert!(u.swallow);
            assert_eq!(u.event, None);

            let rel = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
            assert_eq!(rel.event, None);
        }

        // Win+Up / Win+Down pass through.
        for vk in [VK_UP, VK_DOWN] {
            km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
            let d = km.process_key(down(vk), Some(mods(false, false, false, true)));
            assert!(!d.swallow);
            assert_eq!(d.event, None);
            km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        }

        // Ctrl+Win+Arrow and Shift+Win+Arrow pass through.
        for vk in [VK_LEFT, VK_RIGHT, VK_UP, VK_DOWN] {
            km.process_key(down(VK_LWIN), Some(mods(true, false, false, true)));
            let c = km.process_key(down(vk), Some(mods(true, false, false, true)));
            assert!(!c.swallow);
            assert_eq!(c.event, None);
            km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));

            km.process_key(down(VK_LWIN), Some(mods(false, true, false, true)));
            let s = km.process_key(down(vk), Some(mods(false, true, false, true)));
            assert!(!s.swallow);
            assert_eq!(s.event, None);
            km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        }

        // With win_arrow_horizontal_only = false, legacy behavior stays intact.
        km.set_config(KeyHookConfig {
            win_arrow_enabled: true,
            win_arrow_horizontal_only: false,
            ..Default::default()
        });
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let up_ev = km.process_key(down(VK_UP), Some(mods(false, false, false, true)));
        assert!(up_ev.swallow);
        assert_eq!(up_ev.event, Some(KeyHookEvent::WinArrowUp));
    }

    #[test]
    fn serde_defaults_preserve_start_menu_takeover_when_omitted_and_respect_explicit_false() {
        let omitted: KeyHookConfig = serde_json::from_value(serde_json::json!({
            "altTabEnabled": false,
            "winDEnabled": true
        }))
        .expect("deserialize omitted startMenuTakeover");
        assert!(omitted.start_menu_takeover);
        assert!(!omitted.win_arrow_horizontal_only);

        let explicit_false: KeyHookConfig = serde_json::from_value(serde_json::json!({
            "startMenuTakeover": false,
            "winArrowHorizontalOnly": true
        }))
        .expect("deserialize explicit false");
        assert!(!explicit_false.start_menu_takeover);
        assert!(explicit_false.win_arrow_horizontal_only);

        // Default::default() keeps panic/initial-safe false value.
        let def = KeyHookConfig::default();
        assert!(!def.start_menu_takeover);
        assert!(!def.win_arrow_horizontal_only);
    }

    #[test]
    fn win_arrow_swallow_drains_repeats_and_release_after_disabling_mid_hold_and_self_heals() {
        let mut km = KeyMachine::new(KeyHookConfig {
            win_arrow_enabled: true,
            win_arrow_horizontal_only: true,
            ..Default::default()
        });

        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let first = km.process_key(down(VK_RIGHT), Some(mods(false, false, false, true)));
        assert!(first.swallow);
        assert_eq!(first.event, Some(KeyHookEvent::WinArrowRight));

        // Disable win_arrow mid-hold while VK_RIGHT is still pressed.
        km.set_config(KeyHookConfig {
            win_arrow_enabled: false,
            win_arrow_horizontal_only: false,
            ..Default::default()
        });

        let repeat = km.process_key(down(VK_RIGHT), Some(mods(false, false, false, true)));
        assert!(repeat.swallow);
        assert_eq!(repeat.event, None);

        let release = km.process_key(up(VK_RIGHT), Some(mods(false, false, false, true)));
        assert!(release.swallow);
        assert_eq!(release.event, None);

        let win_up = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        assert_eq!(win_up.event, None);
        assert!(!km.has_any_swallowed_key());

        // Switching to horizontal-only mid-hold must also drain an in-flight Win+Up.
        km.set_config(KeyHookConfig {
            win_arrow_enabled: true,
            win_arrow_horizontal_only: false,
            ..Default::default()
        });
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let up_first = km.process_key(down(VK_UP), Some(mods(false, false, false, true)));
        assert!(up_first.swallow);
        assert_eq!(up_first.event, Some(KeyHookEvent::WinArrowUp));

        km.set_config(KeyHookConfig {
            win_arrow_enabled: true,
            win_arrow_horizontal_only: true,
            ..Default::default()
        });
        let up_repeat = km.process_key(down(VK_UP), Some(mods(false, false, false, true)));
        assert!(up_repeat.swallow);
        assert_eq!(up_repeat.event, None);
        let up_release = km.process_key(up(VK_UP), Some(mods(false, false, false, true)));
        assert!(up_release.swallow);
        assert_eq!(up_release.event, None);
        km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));

        // Lock-screen / UAC self-heal: dropped releases clear stale win_arrow_swallowed.
        km.set_config(KeyHookConfig {
            win_arrow_enabled: true,
            win_arrow_horizontal_only: true,
            ..Default::default()
        });
        km.process_key(down(VK_LWIN), Some(mods(false, false, false, true)));
        let held = km.process_key(down(VK_RIGHT), Some(mods(false, false, false, true)));
        assert!(held.swallow);
        km.set_config(KeyHookConfig {
            win_arrow_enabled: false,
            win_arrow_horizontal_only: false,
            ..Default::default()
        });
        // Both up(VK_LWIN) and up(VK_RIGHT) were lost; plain VK_RIGHT arrives with no Win held.
        let healed = km.process_key(down(VK_RIGHT), Some(mods(false, false, false, false)));
        assert!(!healed.swallow);
        assert_eq!(healed.event, None);
        assert!(!km.has_any_swallowed_key());
    }

    #[test]
    fn deaf_mode_preserves_swallowed_win_down_across_set_config_when_win_tap_disabled() {
        let mut km = KeyMachine::new(KeyHookConfig {
            win_tap_enabled: false,
            win_s_enabled: true,
            ..Default::default()
        });
        km.mark_send_input_blocked();

        let w_down = km.process_key(down(VK_LWIN), Some(mods(false, false, false, false)));
        assert!(w_down.swallow);
        assert_eq!(w_down.event, None);

        // Trigger an unrelated setHookProfile while LWin is held with win_tap_enabled = false.
        km.set_config(KeyHookConfig {
            win_tap_enabled: false,
            win_s_enabled: true,
            win_arrow_enabled: true,
            win_arrow_horizontal_only: true,
            ..Default::default()
        });

        let s_down = km.process_key(down(VK_S), Some(mods(false, false, false, false)));
        assert!(s_down.swallow);
        assert_eq!(s_down.event, Some(KeyHookEvent::WinS));

        let s_up = km.process_key(up(VK_S), Some(mods(false, false, false, false)));
        assert!(s_up.swallow);
        assert_eq!(s_up.event, None);

        let w_up = km.process_key(up(VK_LWIN), Some(mods(false, false, false, false)));
        assert!(w_up.swallow);
        assert_eq!(w_up.event, None);
        assert!(!km.has_any_swallowed_key());
    }
}
