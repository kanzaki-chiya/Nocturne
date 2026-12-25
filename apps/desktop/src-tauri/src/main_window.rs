//! Windows 主窗口 webview 尺寸同步：
//!
//! `Cargo.toml` 为 `tauri` 启用了 `unstable`（面板内置浏览器依赖 `Window::add_child`），
//! `tauri-runtime-wry` 因此将主窗口的 `main` webview 作为子 webview 走比例跟随路径，
//! 在 `TaoWindowEvent::Resized` 中无条件调用 `webview.set_bounds`，未区分最小化。
//! Windows 最小化无边框窗口时会发出约 `146×20`（或 `0×0`）的 `WM_SIZE`，主页面被压扁，
//! 还原时长会话整页重排并白屏数秒。
//!
//! 仅在 Windows 上关闭 `main` webview 的内置 `auto_resize`，改为在主窗口 `Resized` 时
//! 先跳过最小化与零尺寸，再用实时物理客户区尺寸同步 `main` webview 到 `(0, 0, width, height)`。
//! macOS 保持 Tauri 默认行为不变。

#[cfg(windows)]
use tauri::{Manager, PhysicalPosition, PhysicalSize, Rect};

/// 判断窗口尺寸变化时是否应同步主页面与全屏子 webview 的尺寸。
///
/// 最小化期间或宽/高为 0 时返回 `None`，保持最小化前的页面尺寸不动；
/// 其余状态（还原、最大化、贴边、拖动改大小、跨 DPI 显示器移动、全屏）返回当前物理尺寸。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub fn resize_target(minimized: bool, width: u32, height: u32) -> Option<(u32, u32)> {
    if minimized || width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

/// 关闭 Windows 主 webview 的内置比例跟随，改由 [`handle_resized`] 控制尺寸同步。
pub fn configure_resize(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        if let Some(webview) = window.app_handle().get_webview(window.label()) {
            let _ = webview.set_auto_resize(false);
            let minimized = window.is_minimized().unwrap_or(false);
            if let Ok(size) = window.inner_size() {
                if let Some((width, height)) = resize_target(minimized, size.width, size.height) {
                    let _ = webview.set_bounds(Rect {
                        position: PhysicalPosition::new(0, 0).into(),
                        size: PhysicalSize::new(width, height).into(),
                    });
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// 主窗口收到 `WindowEvent::Resized` 时同步 `main` webview 尺寸。
/// 返回 `false` 表示当前处于最小化或零尺寸，调用方应一并跳过全屏子 webview 的重铺。
pub fn handle_resized(window: &tauri::Window) -> bool {
    #[cfg(windows)]
    {
        let minimized = window.is_minimized().unwrap_or(false);
        let Ok(size) = window.inner_size() else {
            return false;
        };
        let Some((width, height)) = resize_target(minimized, size.width, size.height) else {
            return false;
        };
        if let Some(webview) = window.app_handle().get_webview(window.label()) {
            let _ = webview.set_bounds(Rect {
                position: PhysicalPosition::new(0, 0).into(),
                size: PhysicalSize::new(width, height).into(),
            });
        }
        true
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::resize_target;

    #[test]
    fn skips_resize_when_minimized() {
        assert_eq!(resize_target(true, 146, 20), None);
        assert_eq!(resize_target(true, 0, 0), None);
        assert_eq!(resize_target(true, 1200, 760), None);
    }

    #[test]
    fn skips_resize_when_dimension_is_zero() {
        assert_eq!(resize_target(false, 0, 760), None);
        assert_eq!(resize_target(false, 1200, 0), None);
        assert_eq!(resize_target(false, 0, 0), None);
    }

    #[test]
    fn returns_physical_size_when_not_minimized() {
        assert_eq!(resize_target(false, 1200, 760), Some((1200, 760)));
        assert_eq!(resize_target(false, 1920, 1040), Some((1920, 1040)));
        assert_eq!(resize_target(false, 1800, 1140), Some((1800, 1140)));
        assert_eq!(resize_target(false, 960, 1040), Some((960, 1040)));
    }

    #[test]
    fn preserves_size_across_minimize_restore_and_maximize_cycles() {
        let mut current = (1500, 950);
        // 普通状态最小化：保持原尺寸
        if let Some(next) = resize_target(true, 146, 20) {
            current = next;
        }
        assert_eq!(current, (1500, 950));

        // 还原回普通尺寸
        if let Some(next) = resize_target(false, 1500, 950) {
            current = next;
        }
        assert_eq!(current, (1500, 950));

        // 最大化后再最小化：保持最大化尺寸
        if let Some(next) = resize_target(false, 2560, 1392) {
            current = next;
        }
        assert_eq!(current, (2560, 1392));
        if let Some(next) = resize_target(true, 146, 20) {
            current = next;
        }
        assert_eq!(current, (2560, 1392));

        // 从最大化最小化状态还原
        if let Some(next) = resize_target(false, 2560, 1392) {
            current = next;
        }
        assert_eq!(current, (2560, 1392));
    }
}
