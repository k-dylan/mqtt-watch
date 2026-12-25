import { toast } from "sonner";
import { t } from "./i18n";

/**
 * 写入剪贴板：优先 navigator.clipboard，失败时退回 execCommand。
 * Tauri 的 WKWebView 在用户手势内通常可用 Clipboard API。
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 继续尝试降级方案 */
  }
  try {
    const previous = document.activeElement as HTMLElement | null;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    previous?.focus?.({ preventScroll: true });
    return ok;
  } catch {
    return false;
  }
}

/** 复制并给出 toast 反馈。 */
export async function copyWithToast(text: string, label: string): Promise<void> {
  const ok = await copyText(text);
  if (ok) {
    toast.success(t("已复制{label}", { label }));
  } else {
    toast.error(t("复制失败"), { description: t("请手动选中文本后使用系统复制。") });
  }
}
