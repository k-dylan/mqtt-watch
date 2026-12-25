import { Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import type { ThemePreference } from "./types";
import type { MessageKey } from "./i18n";

/** 主题偏好选项（单一来源：顶栏主题菜单、设置弹窗共用）。 */
export const THEME_OPTIONS: {
  value: ThemePreference;
  labelKey: MessageKey;
  icon: LucideIcon;
}[] = [
  { value: "system", labelKey: "跟随系统", icon: Monitor },
  { value: "light", labelKey: "亮色", icon: Sun },
  { value: "dark", labelKey: "暗色", icon: Moon },
];
