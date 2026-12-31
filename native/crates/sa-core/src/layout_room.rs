use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct RectPx {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl RectPx {
    #[inline]
    pub fn approx_eq(&self, other: &Self, tolerance_px: i32) -> bool {
        (self.left - other.left).abs() <= tolerance_px
            && (self.top - other.top).abs() <= tolerance_px
            && (self.right - other.right).abs() <= tolerance_px
            && (self.bottom - other.bottom).abs() <= tolerance_px
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowRoomCandidate {
    pub hwnd: u64,
    pub rect: RectPx,
    pub is_maximized: bool,
    pub is_fullscreen: bool,
    pub is_visible: bool,
    pub is_minimized: bool,
    pub is_shell: bool,
}

/// Returns hwnds of visible, non-minimized, non-shell, maximized, non-fullscreen windows
/// whose bounds hugged `old_work` within `tolerance_px`, so they can be refit to `new_work`.
pub fn compute_follow_room_moves(
    old_work: RectPx,
    new_work: RectPx,
    candidates: &[WindowRoomCandidate],
    tolerance_px: i32,
) -> Vec<u64> {
    if old_work == new_work {
        return Vec::new();
    }
    let tol = tolerance_px.max(0);
    let mut out = Vec::new();
    for c in candidates {
        if !c.is_visible || c.is_minimized || c.is_shell || !c.is_maximized || c.is_fullscreen {
            continue;
        }
        if c.rect.approx_eq(&old_work, tol) {
            out.push(c.hwnd);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_refits_maximized_non_fullscreen_windows_hugging_old_work() {
        let old_work = RectPx {
            left: 0,
            top: 40,
            right: 1920,
            bottom: 1080,
        };
        let new_work = RectPx {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1032,
        };
        let candidates = vec![
            // Matches old_work within tolerance -> include
            WindowRoomCandidate {
                hwnd: 1,
                rect: RectPx {
                    left: 0,
                    top: 42,
                    right: 1920,
                    bottom: 1080,
                },
                is_maximized: true,
                is_fullscreen: false,
                is_visible: true,
                is_minimized: false,
                is_shell: false,
            },
            // Fullscreen -> skip
            WindowRoomCandidate {
                hwnd: 2,
                rect: old_work,
                is_maximized: true,
                is_fullscreen: true,
                is_visible: true,
                is_minimized: false,
                is_shell: false,
            },
            // Normal floating -> skip
            WindowRoomCandidate {
                hwnd: 3,
                rect: old_work,
                is_maximized: false,
                is_fullscreen: false,
                is_visible: true,
                is_minimized: false,
                is_shell: false,
            },
            // Minimized -> skip
            WindowRoomCandidate {
                hwnd: 4,
                rect: old_work,
                is_maximized: true,
                is_fullscreen: false,
                is_visible: true,
                is_minimized: true,
                is_shell: false,
            },
            // Outside tolerance -> skip
            WindowRoomCandidate {
                hwnd: 5,
                rect: RectPx {
                    left: 0,
                    top: 0,
                    right: 1920,
                    bottom: 1000,
                },
                is_maximized: true,
                is_fullscreen: false,
                is_visible: true,
                is_minimized: false,
                is_shell: false,
            },
        ];

        assert_eq!(compute_follow_room_moves(old_work, new_work, &candidates, 4), vec![1]);
        assert!(compute_follow_room_moves(old_work, old_work, &candidates, 4).is_empty());
    }
}
