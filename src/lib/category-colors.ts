/** 分类颜色色板（#RRGGBB），与后端校验保持一致。 */
export const CATEGORY_COLORS: { value: string; label: string }[] = [
  { value: "#e11d48", label: "玫红" },
  { value: "#ea580c", label: "橙" },
  { value: "#d97706", label: "琥珀" },
  { value: "#65a30d", label: "青柠" },
  { value: "#16a34a", label: "绿" },
  { value: "#0d9488", label: "青" },
  { value: "#0891b2", label: "天蓝" },
  { value: "#2563eb", label: "蓝" },
  { value: "#4f46e5", label: "靛蓝" },
  { value: "#7c3aed", label: "紫" },
  { value: "#c026d3", label: "品红" },
  { value: "#64748b", label: "灰" },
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

/** 分类小圆点颜色；对未知颜色回退到中性灰。 */
export function safeCategoryColor(color: string | undefined | null): string {
  if (color && isHexColor(color)) return color;
  return "#64748b";
}
