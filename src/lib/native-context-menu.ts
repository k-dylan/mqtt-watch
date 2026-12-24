/**
 * WKWebView 默认右键菜单包含 Look Up、Translate、Share、Reload 等浏览器动作，
 * 与桌面工具界面无关。普通区域统一拦掉；只有可编辑控件保留系统编辑菜单，
 * 让搜索框、连接表单里的剪切/复制/粘贴仍然可用。
 */
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

export function shouldAllowNativeContextMenu(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(EDITABLE_SELECTOR) !== null;
}

export function installNativeContextMenuGuard(): () => void {
  const handleContextMenu = (event: MouseEvent) => {
    if (shouldAllowNativeContextMenu(event.target)) return;
    event.preventDefault();
  };
  window.addEventListener("contextmenu", handleContextMenu, true);
  return () => window.removeEventListener("contextmenu", handleContextMenu, true);
}
