//! macOS WKWebView 右键菜单的原生兜底。
//!
//! JS 的 `contextmenu` + `preventDefault()` 在 WKWebView 上历史上并不可靠
//! （WebKit bug 244149，macOS 26 尤其）。这里直接钩住 NSView 的
//! `willOpenMenu:withEvent:`：WKWebView 即将展示的 NSMenu 在弹出前被检查，
//! 只有可编辑文本菜单（含 cut:/paste:/selectAll: 动作）放行，其余清空。
//! 因而 Look Up / Translate / Search with Baidu / Share / Speech / Reload
//! 等 WebView 菜单不会出现在普通界面；输入框仍能使用系统剪切/复制/粘贴。

use std::sync::atomic::{AtomicBool, Ordering};

use objc2::ffi::{
    class_addMethod, class_getInstanceMethod, method_exchangeImplementations,
    method_getTypeEncoding,
};
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{msg_send, sel};
use objc2_app_kit::NSMenu;

static INSTALLED: AtomicBool = AtomicBool::new(false);
/// 若 WKWebView 本身没有实现 `willOpenMenu:withEvent:`（当前系统情况），
/// 我们是直接 class_addMethod 阴影覆盖，不能再向原 selector 转发，否则递归。
static SHADOWS: AtomicBool = AtomicBool::new(false);

/// 普通网页菜单可能带 Copy，但不该带真实的文本编辑动作。
/// 只有输入框/文本域的菜单才包含 Paste（通常也有 Cut / Select All）。
fn is_editable_text_menu(menu: &NSMenu) -> bool {
    let items = menu.itemArray();
    actions_allow_native_edit_menu(
        (0..items.count()).map(|index| items.objectAtIndex(index).action()),
    )
}

/// 页面文本右键菜单也带 Copy；只有可编辑文本菜单才带 Cut / Paste / Select All。
fn actions_allow_native_edit_menu(actions: impl IntoIterator<Item = Option<Sel>>) -> bool {
    actions.into_iter().any(|action| {
        matches!(
            action,
            Some(action)
                if action == sel!(cut:) || action == sel!(paste:) || action == sel!(selectAll:)
        )
    })
}

/// 在 WKWebView 类上安装菜单守卫。只能主线程调用一次。
pub fn install_native_context_menu_guard() {
    if INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }

    // SAFETY: 类结构修改只在启动时、由主线程执行一次。
    unsafe {
        let Some(wk) = AnyClass::get(c"WKWebView") else {
            return;
        };
        let Some(view) = AnyClass::get(c"NSView") else {
            return;
        };
        let template =
            class_getInstanceMethod(view as *const AnyClass, sel!(willOpenMenu:withEvent:));
        if template.is_null() {
            return;
        }
        let types = method_getTypeEncoding(template);
        if types.is_null() {
            return;
        }

        let guard_fn: unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject, *mut AnyObject) =
            guard_will_open_menu;
        let imp: Imp = std::mem::transmute::<_, Imp>(guard_fn);

        // 正常情况下 WKWebView 没实现该 selector，直接把守卫加到 WKWebView。
        // 这不会污染 NSView（其他 AppKit 视图仍用原实现）。
        if class_addMethod(
            wk as *const AnyClass as *mut AnyClass,
            sel!(willOpenMenu:withEvent:),
            imp,
            types,
        )
        .as_bool()
        {
            SHADOWS.store(false, Ordering::Relaxed);
            return;
        }

        // 如果系统 WKWebView 已经实现了它，则用私有 selector 做一次标准交换，
        // 守卫仍在真实 selector 上运行，并把调用转发给原实现。
        let private_selector = sel!(mqttWatchWillOpenMenu:withEvent:);
        if !class_addMethod(
            wk as *const AnyClass as *mut AnyClass,
            private_selector,
            imp,
            types,
        )
        .as_bool()
        {
            return;
        }
        let original =
            class_getInstanceMethod(wk as *const AnyClass, sel!(willOpenMenu:withEvent:));
        let guard = class_getInstanceMethod(wk as *const AnyClass, private_selector);
        if original.is_null() || guard.is_null() {
            return;
        }
        SHADOWS.store(false, Ordering::Relaxed);
        method_exchangeImplementations(original as *mut _, guard as *mut _);
    }
}

unsafe extern "C-unwind" fn guard_will_open_menu(
    this: &AnyObject,
    _cmd: Sel,
    menu: *mut AnyObject,
    event: *mut AnyObject,
) {
    if !menu.is_null() {
        // SAFETY: AppKit 传入的是即将弹出的 NSMenu 实例。
        let menu: &NSMenu = unsafe { &*menu.cast() };
        if !is_editable_text_menu(menu) {
            menu.removeAllItems();
        }
    }

    if !SHADOWS.load(Ordering::Relaxed) {
        // SAFETY: 同 receiver、同签名，交换后该 selector 解析到 WKWebView 原实现。
        unsafe {
            let _: () = msg_send![this, willOpenMenu: menu, withEvent: event];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_copy_menu_does_not_count_as_editing() {
        assert!(!actions_allow_native_edit_menu([Some(sel!(copy:))]));
    }

    #[test]
    fn text_editing_actions_pass_the_guard() {
        assert!(actions_allow_native_edit_menu([Some(sel!(cut:))]));
        assert!(actions_allow_native_edit_menu([Some(sel!(paste:))]));
        assert!(actions_allow_native_edit_menu([Some(sel!(selectAll:))]));
        assert!(actions_allow_native_edit_menu([
            Some(sel!(copy:)),
            None,
            Some(sel!(paste:)),
        ]));
    }

    #[test]
    fn empty_or_unknown_menu_is_blocked() {
        assert!(!actions_allow_native_edit_menu([]));
        assert!(!actions_allow_native_edit_menu([None]));
        assert!(!actions_allow_native_edit_menu([Some(sel!(reload:))]));
    }
}
