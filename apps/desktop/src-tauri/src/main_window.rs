//! Windows 主窗口 webview 尺寸同步：
//!
//! `Cargo.toml` 为 `tauri` 启用了 `unstable`（面板内置浏览器依赖 `Window::add_child`），
//! `tauri-runtime-wry` 因此将主窗口的 `main` webview 作为子 webview 走比例跟随路径，
//! 有两个副作用：
//! 1. `TaoWindowEvent::Resized` 无条件调用 `webview.set_bounds`，未区分最小化。Windows 最小化
//!    无边框窗口时会发出约 `146×20`（或 `0×0`）的 `WM_SIZE`，主页面被压扁，还原时长会话整页重排白屏。
//! 2. `wry` 对 `is_child == true` 跳过了 `attach_parent_subclass`（因此不发
//!    `NotifyParentWindowPositionChanged`），且 `set_bounds_inner` 先调 `SetBounds` 再用
//!    `SWP_ASYNCWINDOWPOS` 异步改容器窗口尺寸。跨 DPI 拖屏时，`tao` 在 `WM_DPICHANGED` 内先派发
//!    `ScaleFactorChanged` 再嵌套 `SetWindowPos` 触发 `Resized`，此时 `WM_DPICHANGED` 尚未返回、
//!    子窗口也还没收到 `WM_DPICHANGED_AFTERPARENT`，同步调 `SetBounds` 会让 WebView2 停在旧缩放
//!    换算出的旧视口尺寸（例如 125% → 100% 后窗口 `944×599` 而页面 `946×600`）。
//!
//! 仅在 Windows 上关闭 `main` webview 的内置 `auto_resize`，改为由本模块接管：
//! - 最小化或零尺寸期间跳过边界同步与位置通知，保持页面原尺寸；
//! - `ScaleFactorChanged` 到达后标记待定并推迟到下一轮事件循环（`WM_DPICHANGED` 与
//!   `WM_DPICHANGED_AFTERPARENT` 全部完成后），跳过 `WM_DPICHANGED` 内部的过早 `Resized`；
//! - 同步尺寸时先同步调整 `WRY_WEBVIEW` 容器子窗口（不带 `SWP_ASYNCWINDOWPOS`），再按需通知
//!   `NotifyParentWindowPositionChanged` 并调用 `ICoreWebView2Controller::SetBounds`；
//! - 监听 `ICoreWebView2Controller3::RasterizationScaleChanged`，在 WebView2 异步更新光栅缩放后
//!   按实时物理客户区再校对一次边界；
//! - 窗口非最小化移动（`WindowEvent::Moved`）时补发 `NotifyParentWindowPositionChanged`。
//!
//! macOS 保持 Tauri 默认行为不变。

use std::sync::Arc;
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};

use tauri::Manager;

/// 收到 `WindowEvent::Resized` 时应采取的同步动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub enum ResizedAction {
    /// 最小化或尺寸为 0：保持原尺寸不动。
    Skip,
    /// 正处于跨 DPI 缩放切换（`WM_DPICHANGED` 内部）：跳过本次过早同步，交给延后任务。
    Defer,
    /// 正常尺寸变化：立即按实时物理客户区同步。
    Apply(u32, u32),
}

/// 跨 DPI 缩放与窗口尺寸同步状态机（纯逻辑，供单元测试覆盖）。
#[derive(Debug, Default)]
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
pub struct ResizeCoordinator {
    scale_change_pending: bool,
}

#[cfg_attr(not(any(windows, test)), allow(dead_code))]
impl ResizeCoordinator {
    /// 收到 `WindowEvent::ScaleFactorChanged` 时记录待定状态。
    /// 返回 `true` 表示需要排入一次延后同步，`false` 表示已有排队的延后同步（合并多次跨屏）。
    pub fn on_scale_factor_changed(&mut self) -> bool {
        if self.scale_change_pending {
            return false;
        }
        self.scale_change_pending = true;
        true
    }

    /// 收到 `WindowEvent::Resized` 时决策跳过、延后还是立即应用。
    pub fn on_resized(&self, minimized: bool, width: u32, height: u32) -> ResizedAction {
        let Some((w, h)) = resize_target(minimized, width, height) else {
            return ResizedAction::Skip;
        };
        if self.scale_change_pending {
            return ResizedAction::Defer;
        }
        ResizedAction::Apply(w, h)
    }

    /// `WM_DPICHANGED` 与 `WM_DPICHANGED_AFTERPARENT` 结束后在事件循环下一轮执行：
    /// 清除待定标记并返回当前实时客户区应应用的物理尺寸（若期间已最小化则返回 `None`）。
    pub fn on_deferred_scale_sync(
        &mut self,
        minimized: bool,
        width: u32,
        height: u32,
    ) -> Option<(u32, u32)> {
        self.scale_change_pending = false;
        resize_target(minimized, width, height)
    }

    /// 收到 `WindowEvent::Moved` 时是否应通知 WebView2 父窗口位置变化。
    /// 最小化期间窗口会被移到 `(-32000, -32000)`，必须跳过。
    pub fn should_notify_position(minimized: bool) -> bool {
        !minimized
    }
}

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

#[cfg(windows)]
fn coordinator() -> &'static Mutex<ResizeCoordinator> {
    static COORD: OnceLock<Mutex<ResizeCoordinator>> = OnceLock::new();
    COORD.get_or_init(|| Mutex::new(ResizeCoordinator::default()))
}

fn notify_fullscreen_children(app: &tauri::AppHandle) {
    if let Some(browsers) = app.try_state::<Arc<crate::browser::BrowserState>>() {
        browsers.window_resized(app);
    }
    if let Some(artifacts) = app.try_state::<Arc<crate::artifact_view::ArtifactViewState>>() {
        artifacts.window_resized(app);
    }
}

#[cfg(windows)]
fn apply_bounds_to_webview(
    webview: &tauri::Webview,
    parent_hwnd: Option<isize>,
    width: u32,
    height: u32,
    notify_position: bool,
) {
    let _ = webview.with_webview(move |platform| {
        use windows::Win32::Foundation::{HWND, RECT};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
        };

        let controller = platform.controller();
        let w = width.min(i32::MAX as u32) as i32;
        let h = height.min(i32::MAX as u32) as i32;
        // SAFETY: `with_webview` 在主线程执行，回调期间 `controller` 指向有效的 WebView2 控制器。
        unsafe {
            let mut container = HWND::default();
            if controller.ParentWindow(&mut container).is_ok()
                && !container.0.is_null()
                && parent_hwnd.map_or(true, |parent| container.0 as isize != parent)
            {
                // 先同步调整 wry 的容器子窗口（不带 SWP_ASYNCWINDOWPOS），再通知位置与设置 bounds，
                // 确保容器窗口与 WebView2 内部视口在同一消息轮次内对齐。
                SetWindowPos(
                    container.0,
                    std::ptr::null_mut(),
                    0,
                    0,
                    w,
                    h,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                );
            }
            if notify_position {
                let _ = controller.NotifyParentWindowPositionChanged();
            }
            let _ = controller.SetBounds(RECT {
                left: 0,
                top: 0,
                right: w,
                bottom: h,
            });
        }
    });
}

#[cfg(windows)]
fn post_main_thread_sync(app: tauri::AppHandle, label: String, clear_pending: bool) {
    // `tauri-runtime-wry` 的 `run_on_main_thread` 在主线程调用时会同步立即执行；
    // 借后台线程排入事件循环队列（`PostMessageW`），确保晚于 `WM_DPICHANGED` 与
    // `WM_DPICHANGED_AFTERPARENT` 全部返回后再读取实时客户区并同步 WebView2。
    std::thread::spawn(move || {
        let main = app.clone();
        let _ = main.run_on_main_thread(move || {
            let Some(window) = app.get_window(&label) else {
                if clear_pending {
                    let mut coord = coordinator()
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let _ = coord.on_deferred_scale_sync(true, 0, 0);
                }
                return;
            };
            let minimized = window.is_minimized().unwrap_or(false);
            let Ok(size) = window.inner_size() else {
                if clear_pending {
                    let mut coord = coordinator()
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let _ = coord.on_deferred_scale_sync(true, 0, 0);
                }
                return;
            };
            let target = if clear_pending {
                let mut coord = coordinator()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                coord.on_deferred_scale_sync(minimized, size.width, size.height)
            } else {
                resize_target(minimized, size.width, size.height)
            };
            let Some((width, height)) = target else {
                return;
            };
            if let Some(webview) = app.get_webview(&label) {
                let parent_hwnd = window.hwnd().ok().map(|h| h.0 as isize);
                apply_bounds_to_webview(&webview, parent_hwnd, width, height, true);
            }
            notify_fullscreen_children(&app);
        });
    });
}

/// 关闭 Windows 主 webview 的内置比例跟随，改由本模块控制尺寸同步，并挂接 WebView2 光栅缩放监听。
pub fn configure_resize(window: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let label = window.label().to_string();
        if let Some(webview) = window.app_handle().get_webview(&label) {
            let _ = webview.set_auto_resize(false);
            let minimized = window.is_minimized().unwrap_or(false);
            if let Ok(size) = window.inner_size() {
                if let Some((width, height)) = resize_target(minimized, size.width, size.height) {
                    let parent_hwnd = window.hwnd().ok().map(|h| h.0 as isize);
                    apply_bounds_to_webview(&webview, parent_hwnd, width, height, false);
                }
            }

            let app = window.app_handle().clone();
            let scale_label = label.clone();
            let _ = webview.with_webview(move |platform| {
                use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller3;
                use webview2_com::RasterizationScaleChangedEventHandler;
                use windows::core::Interface;

                if let Ok(controller3) = platform.controller().cast::<ICoreWebView2Controller3>() {
                    let mut token = Default::default();
                    let handler =
                        RasterizationScaleChangedEventHandler::create(Box::new(move |_, _| {
                            // WebView2 异步切换光栅缩放后，再排一次主线程实时边界校对
                            post_main_thread_sync(app.clone(), scale_label.clone(), false);
                            Ok(())
                        }));
                    // SAFETY: `with_webview` 在主线程执行，回调期间 `controller3` 有效。
                    let _ =
                        unsafe { controller3.add_RasterizationScaleChanged(&handler, &mut token) };
                }
            });
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// 主窗口收到 `WindowEvent::Resized` 时同步 `main` webview 及全屏子 webview 尺寸。
pub fn handle_resized(window: &tauri::Window) {
    #[cfg(windows)]
    {
        let minimized = window.is_minimized().unwrap_or(false);
        let Ok(size) = window.inner_size() else {
            return;
        };
        let action = {
            let coord = coordinator()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            coord.on_resized(minimized, size.width, size.height)
        };
        match action {
            ResizedAction::Skip | ResizedAction::Defer => {}
            ResizedAction::Apply(width, height) => {
                if let Some(webview) = window.app_handle().get_webview(window.label()) {
                    let parent_hwnd = window.hwnd().ok().map(|h| h.0 as isize);
                    apply_bounds_to_webview(&webview, parent_hwnd, width, height, false);
                }
                notify_fullscreen_children(window.app_handle());
            }
        }
    }
    #[cfg(not(windows))]
    {
        notify_fullscreen_children(window.app_handle());
    }
}

/// 主窗口收到 `WindowEvent::ScaleFactorChanged` 时推迟一次主线程尺寸同步，
/// 等待 `WM_DPICHANGED` 与子窗口 `WM_DPICHANGED_AFTERPARENT` 全部完成后再对齐边界。
pub fn handle_scale_factor_changed(window: &tauri::Window) {
    #[cfg(windows)]
    {
        let should_schedule = {
            let mut coord = coordinator()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            coord.on_scale_factor_changed()
        };
        if should_schedule {
            post_main_thread_sync(
                window.app_handle().clone(),
                window.label().to_string(),
                true,
            );
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// 主窗口收到 `WindowEvent::Moved` 时通知 WebView2 父窗口位置变更（最小化期间跳过）。
pub fn handle_moved(window: &tauri::Window) {
    #[cfg(windows)]
    {
        let minimized = window.is_minimized().unwrap_or(false);
        if !ResizeCoordinator::should_notify_position(minimized) {
            return;
        }
        if let Some(webview) = window.app_handle().get_webview(window.label()) {
            let _ = webview.with_webview(|platform| {
                // SAFETY: `with_webview` 在主线程执行，`controller` 指向有效的 WebView2 控制器。
                unsafe {
                    let _ = platform.controller().NotifyParentWindowPositionChanged();
                }
            });
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

#[cfg(test)]
mod tests {
    use super::{resize_target, ResizeCoordinator, ResizedAction};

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

    #[test]
    fn defers_resized_inside_wm_dpichanged_and_applies_live_client_rect_after() {
        let mut coord = ResizeCoordinator::default();
        let mut applied = (1182, 750);

        // 跨屏前普通 resize（125% 屏）立即应用
        assert_eq!(
            coord.on_resized(false, 1182, 750),
            ResizedAction::Apply(1182, 750)
        );

        // WM_DPICHANGED（125% → 100%）：tao 先发 ScaleFactorChanged
        assert!(coord.on_scale_factor_changed());
        // 紧随其后 tao 在 WM_DPICHANGED 内调 SetWindowPos 触发的 Resized(944, 599) 被推迟，
        // 避免在 WM_DPICHANGED_AFTERPARENT 之前过早调用 SetBounds
        assert_eq!(coord.on_resized(false, 944, 599), ResizedAction::Defer);
        assert_eq!(applied, (1182, 750));

        // 下一轮消息循环执行延后同步：使用实时物理客户区 944×599，而非旧缩放推导的 946×600
        if let Some(next) = coord.on_deferred_scale_sync(false, 944, 599) {
            applied = next;
        }
        assert_eq!(applied, (944, 599));

        // 待定状态已清除：之后的常规 resize 恢复立即应用
        assert_eq!(
            coord.on_resized(false, 1920, 1032),
            ResizedAction::Apply(1920, 1032)
        );
    }

    #[test]
    fn coalesces_rapid_scale_changes_and_respects_minimize_during_deferral() {
        let mut coord = ResizeCoordinator::default();
        assert!(coord.on_scale_factor_changed());
        // 连续跨屏在延后任务执行前合并为一次
        assert!(!coord.on_scale_factor_changed());
        // 若期间窗口最小化，Resized 仍 Skip 且延后任务也不下发最小化尺寸
        assert_eq!(coord.on_resized(true, 183, 25), ResizedAction::Skip);
        assert_eq!(coord.on_deferred_scale_sync(true, 183, 25), None);
        // 延后任务已清除待定状态，还原时能立即同步
        assert_eq!(
            coord.on_resized(false, 944, 599),
            ResizedAction::Apply(944, 599)
        );
    }

    #[test]
    fn skips_position_notification_when_minimized() {
        assert!(ResizeCoordinator::should_notify_position(false));
        assert!(!ResizeCoordinator::should_notify_position(true));
    }
}
