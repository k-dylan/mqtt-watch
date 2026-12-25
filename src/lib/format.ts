import type {
  ConnectionRuntime,
  ConnectionStatus,
  ExportFormat,
} from "./types";
import { t, type MessageKey } from "./i18n";

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 本地时间 HH:mm:ss.SSS（列表时间列）。 */
export function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return "—";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(
    d.getMilliseconds(),
  ).padStart(3, "0")}`;
}

/** 本地时间 YYYY-MM-DD HH:mm:ss.SSS（详情属性）。 */
export function formatDateTime(epochMs: number): string {
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(
    d.getHours(),
  )}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(
    d.getMilliseconds(),
  ).padStart(3, "0")}`;
}

/** 默认导出文件名：mqtt-watch-YYYY-MM-DD-HHmmss.json/csv（本地时间）。 */
export function exportFilename(format: ExportFormat, now: Date = new Date()): string {
  const date = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  return `mqtt-watch-${date}-${time}.${format}`;
}

export function formatNumber(value: number): string {
  try {
    return value.toLocaleString("en-US");
  } catch {
    return String(value);
  }
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/* ---------- 服务状态 ---------- */

export type EffectiveStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

const STATUS_LABEL_KEYS: Record<EffectiveStatus, MessageKey> = {
  disconnected: "未连接",
  connecting: "连接中…",
  connected: "已连接",
  reconnecting: "重连中",
  error: "连接失败",
};

export function statusText(status: EffectiveStatus): string {
  return t(STATUS_LABEL_KEYS[status]);
}

/** 将运行时状态 + error 归纳为界面使用的有效状态。 */
export function effectiveStatus(runtime: ConnectionRuntime | undefined): EffectiveStatus {
  if (!runtime) return "disconnected";
  if (runtime.status === "connected") return "connected";
  if (runtime.status === "connecting") return "connecting";
  if (runtime.status === "reconnecting") return "reconnecting";
  if (runtime.error) return "error";
  return "disconnected";
}

export function statusLabel(runtime: ConnectionRuntime | undefined): string {
  const eff = effectiveStatus(runtime);
  if (eff === "reconnecting") {
    const r = runtime?.retryInMs;
    if (r != null && r > 0) {
      const seconds = Math.max(1, Math.round(r / 1000));
      return t("重连中 · {seconds} 秒后重试", { seconds });
    }
    return t("重连中…");
  }
  return statusText(eff);
}

export type ConnectionGroups<T extends { id: string }> = {
  connected: T[];
  connecting: T[];
  reconnecting: T[];
  disconnected: T[];
};

/**
 * 按运行时原始状态分组（与后端 status 字段一致；带 error 的 disconnected 仍归入 disconnected，
 * 是否「连接失败」用 effectiveStatus 另行判断）。应用栏 / 侧栏 / 报文区的连接计数共用这一份。
 */
export function groupConnectionsByRuntime<T extends { id: string }>(
  connections: T[],
  runtimes: Record<string, ConnectionRuntime>,
): ConnectionGroups<T> {
  const groups: ConnectionGroups<T> = {
    connected: [],
    connecting: [],
    reconnecting: [],
    disconnected: [],
  };
  for (const connection of connections) {
    const status = runtimes[connection.id]?.status;
    if (status === "connected" || status === "connecting" || status === "reconnecting") {
      groups[status].push(connection);
    } else {
      groups.disconnected.push(connection);
    }
  }
  return groups;
}

export const STATUS_TEXT_CLASS: Record<EffectiveStatus, string> = {
  connected: "text-[var(--status-connected)]",
  connecting: "text-[var(--status-connecting)]",
  reconnecting: "text-[var(--status-reconnecting)]",
  error: "text-[var(--status-error)]",
  disconnected: "text-faint",
};

export const STATUS_DOT_CLASS: Record<EffectiveStatus, string> = {
  connected: "bg-[var(--status-connected)]",
  connecting: "bg-[var(--status-connecting)] animate-pulse",
  reconnecting: "bg-[var(--status-reconnecting)] animate-pulse",
  error: "bg-[var(--status-error)]",
  disconnected: "bg-[var(--status-offline)]",
};

export const STATUS_DOT_RING: Record<EffectiveStatus, string> = {
  connected: "shadow-[0_0_0_3px_color-mix(in_srgb,var(--status-connected)_18%,transparent)]",
  connecting: "shadow-[0_0_0_3px_color-mix(in_srgb,var(--status-connecting)_16%,transparent)]",
  reconnecting: "shadow-[0_0_0_3px_color-mix(in_srgb,var(--status-reconnecting)_16%,transparent)]",
  error: "shadow-[0_0_0_3px_color-mix(in_srgb,var(--status-error)_16%,transparent)]",
  disconnected: "",
};

/** 无 error 的默认运行时。 */
export function defaultRuntime(status: ConnectionStatus = "disconnected"): ConnectionRuntime {
  return { status, error: null, retryInMs: null };
}

export function connectionHasError(runtime: ConnectionRuntime | undefined): boolean {
  if (!runtime) return false;
  return Boolean(runtime.error) && runtime.status !== "connected";
}
