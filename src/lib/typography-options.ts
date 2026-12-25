import type { MonoFontPreference, Preferences, UiFontPreference } from "./types";
import type { MessageKey } from "./i18n";

/** 文字样式偏好的默认值；与 Rust 侧 `Preferences::default()` 保持一致。 */
export const DEFAULT_UI_FONT_SIZE = 12;
export const DEFAULT_MONO_FONT_SIZE = 11.5;

export const UI_FONT_SIZE_OPTIONS = [11, 12, 13, 14] as const;
export const MONO_FONT_SIZE_OPTIONS = [10, 11, 11.5, 12, 13, 14, 15, 16] as const;

export const UI_FONT_OPTIONS: { value: UiFontPreference; labelKey: MessageKey }[] = [
  { value: "system", labelKey: "系统默认" },
  { value: "pingfang", labelKey: "苹方" },
  { value: "songti", labelKey: "宋体" },
  { value: "kaiti", labelKey: "楷体" },
];

export const MONO_FONT_OPTIONS: { value: MonoFontPreference; labelKey: MessageKey }[] = [
  { value: "system", labelKey: "系统等宽" },
  { value: "sf-mono", labelKey: "SF Mono" },
  { value: "menlo", labelKey: "Menlo" },
  { value: "monaco", labelKey: "Monaco" },
];

/**
 * 运行时通过 CSS 变量 `--ui-font` / `--mono-font` 应用的字体栈。
 * 只提供本机系统字体的预设，不打包任何字体文件；缺字时回退到系统字体。
 */
export const UI_FONT_STACKS: Record<UiFontPreference, string> = {
  system:
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", sans-serif',
  pingfang:
    '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, "Helvetica Neue", sans-serif',
  songti:
    '"Songti SC", "宋体-简", STSong, SimSun, "Noto Serif CJK SC", "Times New Roman", serif',
  kaiti: '"Kaiti SC", "楷体-简", STKaiti, KaiTi, serif',
};

export const MONO_FONT_STACKS: Record<MonoFontPreference, string> = {
  system:
    '"SF Mono", ui-monospace, "JetBrains Mono", "Cascadia Code", Menlo, Consolas, "PingFang SC", monospace',
  "sf-mono": '"SF Mono", ui-monospace, Menlo, "PingFang SC", monospace',
  menlo: 'Menlo, "SF Mono", ui-monospace, "PingFang SC", monospace',
  monaco: 'Monaco, Menlo, "PingFang SC", monospace',
};

export const DEFAULT_TYPOGRAPHY: Pick<
  Preferences,
  "uiFont" | "uiFontSize" | "monoFont" | "monoFontSize"
> = {
  uiFont: "system",
  uiFontSize: DEFAULT_UI_FONT_SIZE,
  monoFont: "system",
  monoFontSize: DEFAULT_MONO_FONT_SIZE,
};

export function isUiFontSize(value: number): boolean {
  return (UI_FONT_SIZE_OPTIONS as readonly number[]).includes(value);
}

export function isMonoFontSize(value: number): boolean {
  return (MONO_FONT_SIZE_OPTIONS as readonly number[]).includes(value);
}
