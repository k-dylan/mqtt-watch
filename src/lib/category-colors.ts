import type { MessageKey } from "./i18n";

/** 分类颜色色板（#RRGGBB），与后端校验保持一致。 */
export const CATEGORY_COLORS: { value: string; labelKey: MessageKey }[] = [
  { value: "#e11d48", labelKey: "玫红" },
  { value: "#ea580c", labelKey: "橙" },
  { value: "#d97706", labelKey: "琥珀" },
  { value: "#65a30d", labelKey: "青柠" },
  { value: "#16a34a", labelKey: "绿" },
  { value: "#0d9488", labelKey: "青" },
  { value: "#0891b2", labelKey: "天蓝" },
  { value: "#2563eb", labelKey: "蓝" },
  { value: "#4f46e5", labelKey: "靛蓝" },
  { value: "#7c3aed", labelKey: "紫" },
  { value: "#c026d3", labelKey: "品红" },
  { value: "#64748b", labelKey: "灰" },
];

export const DEFAULT_CATEGORY_COLOR = "#0d9488";

export const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isHexColor(value: string): boolean {
  return HEX_COLOR_RE.test(value);
}

/** 给 #RRGGBB 追加 8 位 alpha（如 "1f" 约 12% 不透明度）。 */
export function withAlpha(color: string, alphaHex: string): string {
  if (!isHexColor(color)) return `rgba(13, 148, 136, 0.12)`;
  return `${color}${alphaHex}`;
}
