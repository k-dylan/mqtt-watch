import { useEffect, useState } from "react";
import { useApp } from "@/lib/store";

/**
 * 解析主题：system 时监听 matchMedia('(prefers-color-scheme: dark)')，
 * 并把结果写到 <html> 的 .dark 类与 color-scheme（统一由 CSS 变量驱动）。
 */
export function useResolvedTheme(): "light" | "dark" {
  const theme = useApp((s) => s.preferences.theme);
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let media: MediaQueryList;
    try {
      media = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return;
    }
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const resolved: "light" | "dark" =
    theme === "system" ? (systemDark ? "dark" : "light") : theme;

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", resolved === "dark");
    root.style.colorScheme = resolved;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", resolved === "dark" ? "#0c1210" : "#f4f7f5");
  }, [resolved]);

  return resolved;
}
