import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * 让 tailwind-merge 认识 styles.css 里自定义的字号 token（text-9 … text-15），
 * 否则同一元素上的字号覆盖不会按 Tailwind 的冲突规则合并。
 */
const mergeClasses = extendTailwindMerge({
  extend: {
    theme: {
      text: ["9", "10", "10-5", "11", "11-5", "12", "12-5", "13", "13-5", "14", "15"],
    },
  },
});

export function cn(...inputs: ClassValue[]): string {
  return mergeClasses(clsx(inputs));
}

/** 生成前端本地唯一 id（处理器步骤等）。 */
export function generateId(prefix = "id"): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* 忽略：退回时间戳方案 */
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 形如 mqtt-watch-3fa9c2d1 的默认 Client ID。 */
export function generateClientId(): string {
  const bytes = new Uint8Array(4);
  try {
    crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `mqtt-watch-${hex}`;
}

export function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 从可能为空的用户输入里取首字符作为服务图标文案。 */
export function initialOf(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0] ?? "?";
  return first.toUpperCase();
}
