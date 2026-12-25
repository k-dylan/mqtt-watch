import { useEffect } from "react";
import { useApp } from "@/lib/store";
import {
  DEFAULT_MONO_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MONO_FONT_STACKS,
  UI_FONT_STACKS,
} from "@/lib/typography-options";

/**
 * 把文字样式偏好应用到根元素：字号以当前基准值换算成缩放系数，
 * 字体栈写入 CSS 变量。`styles.css` 中所有字号 token 都以 `--text-scale`
 * 为基准，`.font-mono` 子树则改用 `--mono-text-scale`。
 */
export function useTypography(): void {
  const uiFont = useApp((s) => s.preferences.uiFont);
  const uiFontSize = useApp((s) => s.preferences.uiFontSize);
  const monoFont = useApp((s) => s.preferences.monoFont);
  const monoFontSize = useApp((s) => s.preferences.monoFontSize);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--ui-text-scale", String(uiFontSize / DEFAULT_UI_FONT_SIZE));
    root.style.setProperty("--mono-text-scale", String(monoFontSize / DEFAULT_MONO_FONT_SIZE));
    root.style.setProperty("--ui-font", UI_FONT_STACKS[uiFont] ?? UI_FONT_STACKS.system);
    root.style.setProperty("--mono-font", MONO_FONT_STACKS[monoFont] ?? MONO_FONT_STACKS.system);
  }, [uiFont, uiFontSize, monoFont, monoFontSize]);
}
