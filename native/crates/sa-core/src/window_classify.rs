use crate::layout_room::RectPx;

pub const WS_CAPTION_BIT: u64 = 0x00C0_0000;
pub const WS_THICKFRAME_BIT: u64 = 0x0004_0000;
pub const WS_EX_LAYERED_BIT: u64 = 0x0008_0000;
pub const WS_EX_TRANSPARENT_BIT: u64 = 0x0000_0020;
pub const WS_EX_TOPMOST_BIT: u64 = 0x0000_0008;
pub const WS_EX_APPWINDOW_BIT: u64 = 0x0004_0000;
pub const WS_EX_TOOLWINDOW_BIT: u64 = 0x0000_0080;
pub const WS_EX_NOACTIVATE_BIT: u64 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FullscreenVerdict {
    Fullscreen,
    Skip,
    Occluding,
}

#[derive(Debug, Clone)]
pub struct FullscreenCandidate {
    pub is_self_process: bool,
    pub is_visible: bool,
    pub is_minimized: bool,
    pub is_maximized: bool,
    pub is_cloaked: bool,
    pub is_ignored_class_or_title: bool,
    pub has_owner: bool,
    pub style: u64,
    pub ex_style: u64,
    pub rect: RectPx,
}

pub fn rect_covers_display(rc: RectPx, display: RectPx, tolerance_px: i32) -> bool {
    rc.left <= display.left + tolerance_px
        && rc.top <= display.top + tolerance_px
        && rc.right >= display.right - tolerance_px
        && rc.bottom >= display.bottom - tolerance_px
}

pub fn evaluate_fullscreen_window(
    cand: &FullscreenCandidate,
    display: RectPx,
    tolerance_px: i32,
) -> FullscreenVerdict {
    if cand.is_self_process
        || !cand.is_visible
        || cand.is_minimized
        || cand.is_cloaked
        || cand.is_ignored_class_or_title
    {
        return FullscreenVerdict::Skip;
    }

    let is_layered = (cand.ex_style & WS_EX_LAYERED_BIT) != 0;
    let is_transparent = (cand.ex_style & WS_EX_TRANSPARENT_BIT) != 0;
    if is_layered && is_transparent {
        return FullscreenVerdict::Skip;
    }

    let is_tool = (cand.ex_style & WS_EX_TOOLWINDOW_BIT) != 0;
    let is_app = (cand.ex_style & WS_EX_APPWINDOW_BIT) != 0;
    let is_no_activate = (cand.ex_style & WS_EX_NOACTIVATE_BIT) != 0;
    if (is_tool || is_no_activate) && !is_app {
        return FullscreenVerdict::Skip;
    }

    if !rect_covers_display(cand.rect, display, tolerance_px) {
        return FullscreenVerdict::Skip;
    }

    let has_caption = (cand.style & WS_CAPTION_BIT) == WS_CAPTION_BIT;
    let has_thick_frame = (cand.style & WS_THICKFRAME_BIT) != 0;
    if !cand.is_maximized && !has_caption && !has_thick_frame {
        return FullscreenVerdict::Fullscreen;
    }

    let is_topmost = (cand.ex_style & WS_EX_TOPMOST_BIT) != 0;
    let is_owned_popup = cand.has_owner && !is_app;
    if is_topmost || is_owned_popup {
        return FullscreenVerdict::Skip;
    }
    FullscreenVerdict::Occluding
}

/// Inserts high Z-band supplemental fullscreen candidates (e.g. `ApplicationFrameWindow`)
/// immediately ahead of the first non-topmost desktop window so lower maximized windows
/// cannot erroneously occlude them during fullscreen evaluation.
pub fn merge_high_zband_fullscreen_candidates(
    enum_candidates: &[FullscreenCandidate],
    supplemental_high_zband: &[FullscreenCandidate],
) -> Vec<FullscreenCandidate> {
    if supplemental_high_zband.is_empty() {
        return enum_candidates.to_vec();
    }
    let insert_at = enum_candidates
        .iter()
        .position(|c| (c.ex_style & WS_EX_TOPMOST_BIT) == 0)
        .unwrap_or(enum_candidates.len());
    let mut merged = Vec::with_capacity(enum_candidates.len() + supplemental_high_zband.len());
    merged.extend_from_slice(&enum_candidates[..insert_at]);
    merged.extend_from_slice(supplemental_high_zband);
    merged.extend_from_slice(&enum_candidates[insert_at..]);
    merged
}

pub fn is_display_covered_by_fullscreen(
    z_order_top_to_bottom: &[FullscreenCandidate],
    display: RectPx,
    tolerance_px: i32,
) -> bool {
    for cand in z_order_top_to_bottom {
        match evaluate_fullscreen_window(cand, display, tolerance_px) {
            FullscreenVerdict::Fullscreen => return true,
            FullscreenVerdict::Occluding => return false,
            FullscreenVerdict::Skip => continue,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON: RectPx = RectPx {
        left: 0,
        top: 0,
        right: 1920,
        bottom: 1080,
    };

    fn base_cand(rect: RectPx) -> FullscreenCandidate {
        FullscreenCandidate {
            is_self_process: false,
            is_visible: true,
            is_minimized: false,
            is_maximized: false,
            is_cloaked: false,
            is_ignored_class_or_title: false,
            has_owner: false,
            style: 0,
            ex_style: WS_EX_APPWINDOW_BIT,
            rect,
        }
    }

    #[test]
    fn covers_all_fullscreen_z_order_edge_cases() {
        let chrome_fs = base_cand(MON);
        // 1. Borderless HTML5 video fullscreen
        assert!(is_display_covered_by_fullscreen(std::slice::from_ref(&chrome_fs), MON, 4));

        // 2. Owned "Press Esc to exit full screen" bubble above fullscreen
        let mut esc_popup = base_cand(RectPx { left: 760, top: 40, right: 1160, bottom: 120 });
        esc_popup.has_owner = true;
        esc_popup.ex_style = WS_EX_TOPMOST_BIT;
        assert!(is_display_covered_by_fullscreen(&[esc_popup, chrome_fs.clone()], MON, 4));

        // 3. Topmost PiP window above fullscreen
        let mut pip = base_cand(RectPx { left: 1400, top: 700, right: 1880, bottom: 1000 });
        pip.ex_style = WS_EX_TOPMOST_BIT | WS_EX_APPWINDOW_BIT;
        assert!(is_display_covered_by_fullscreen(&[pip, chrome_fs.clone()], MON, 4));

        // 4. Click-through fullscreen overlay alone is false, above fullscreen video is true
        let mut dimmer = base_cand(MON);
        dimmer.ex_style = WS_EX_LAYERED_BIT | WS_EX_TRANSPARENT_BIT | WS_EX_TOPMOST_BIT;
        assert!(!is_display_covered_by_fullscreen(std::slice::from_ref(&dimmer), MON, 4));
        assert!(is_display_covered_by_fullscreen(&[dimmer, chrome_fs], MON, 4));

        // 5. Maximized caption window is NOT fullscreen and occludes anything below
        let mut max_edge = base_cand(MON);
        max_edge.style = WS_CAPTION_BIT;
        max_edge.is_maximized = true;
        assert!(!is_display_covered_by_fullscreen(&[max_edge, base_cand(MON)], MON, 4));
    }

    #[test]
    fn merges_high_zband_uwp_candidates_ahead_of_maximized_desktop_windows() {
        let mut max_desktop = base_cand(MON);
        max_desktop.style = WS_CAPTION_BIT;
        max_desktop.is_maximized = true;

        let uwp_fs = base_cand(MON);

        // Appending at the tail would wrongly return false due to max_desktop occlusion.
        let merged = merge_high_zband_fullscreen_candidates(
            std::slice::from_ref(&max_desktop),
            std::slice::from_ref(&uwp_fs),
        );
        assert!(is_display_covered_by_fullscreen(&merged, MON, 4));

        // Topmost PiP stays ahead of supplemental UWP and is skipped cleanly.
        let mut pip = base_cand(RectPx { left: 1400, top: 700, right: 1880, bottom: 1000 });
        pip.ex_style = WS_EX_TOPMOST_BIT | WS_EX_APPWINDOW_BIT;
        let merged_with_pip = merge_high_zband_fullscreen_candidates(
            &[pip, max_desktop],
            std::slice::from_ref(&uwp_fs),
        );
        assert_eq!(merged_with_pip[0].ex_style & WS_EX_TOPMOST_BIT, WS_EX_TOPMOST_BIT);
        assert!(is_display_covered_by_fullscreen(&merged_with_pip, MON, 4));

        // Cloaked/minimized supplemental UWP must not occlude a normal fullscreen window below it.
        let mut cloaked_uwp = base_cand(MON);
        cloaked_uwp.is_cloaked = true;
        let mut min_uwp = base_cand(MON);
        min_uwp.is_minimized = true;
        let merged_skip = merge_high_zband_fullscreen_candidates(
            std::slice::from_ref(&uwp_fs),
            &[cloaked_uwp, min_uwp],
        );
        assert!(is_display_covered_by_fullscreen(&merged_skip, MON, 4));
    }
}
