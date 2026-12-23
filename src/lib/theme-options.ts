import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import type { ThemePreference } from "./types";

/** 主题偏好选项（单一来源：顶栏主题菜单、设置弹窗共用）。 */
export const THEME_OPTIONS: {
  value: ThemePreference;
  label: string;
  icon: LucideIcon;
}[] = [
  { value: "system", label: "跟随系统", icon: Monitor },
  { value: "light", label: "亮色", icon: Sun },
  { value: "dark", label: "暗色", icon: Moon },
];
