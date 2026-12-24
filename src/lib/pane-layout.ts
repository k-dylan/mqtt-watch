/**
 * 三栏工作区的宽度约束与本地持久化。
 *
 * 左栏（服务）与中栏（Topic）有明确宽度；右栏（报文）吃掉剩余空间。
 * 约束保证无论怎样拉动，窗口最小宽度 1120 下三栏都至少保留可用空间。
 */
export type PaneWidths = {
  sidebarWidth: number;
  topicWidth: number;
};

export const COLLAPSED_SIDEBAR_WIDTH = 52;
export const DEFAULT_SIDEBAR_WIDTH = 232;
export const DEFAULT_TOPIC_WIDTH = 240;
export const MIN_SIDEBAR_WIDTH = 176;
export const MAX_SIDEBAR_WIDTH = 360;
export const MIN_TOPIC_WIDTH = 180;
export const MAX_TOPIC_WIDTH = 420;
export const MIN_MESSAGE_WIDTH = 380;
export const KEYBOARD_RESIZE_STEP = 16;
export const PANE_WIDTHS_STORAGE_KEY = "mqtt-watch.pane-widths.v1";

export const DEFAULT_PANE_WIDTHS: PaneWidths = {
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  topicWidth: DEFAULT_TOPIC_WIDTH,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
}

/** 读取本地偏好时兜底：非对象、非数字、越界值都落到合法宽度。 */
export function normalizePaneWidths(value: unknown): PaneWidths {
  const raw = value && typeof value === "object" ? (value as Partial<PaneWidths>) : {};
  return {
    sidebarWidth: clamp(
      finiteOr(raw.sidebarWidth, DEFAULT_SIDEBAR_WIDTH),
      MIN_SIDEBAR_WIDTH,
      MAX_SIDEBAR_WIDTH,
    ),
    topicWidth: clamp(
      finiteOr(raw.topicWidth, DEFAULT_TOPIC_WIDTH),
      MIN_TOPIC_WIDTH,
      MAX_TOPIC_WIDTH,
    ),
  };
}

export function loadPaneWidths(): PaneWidths {
  try {
    if (typeof localStorage === "undefined") return DEFAULT_PANE_WIDTHS;
    return normalizePaneWidths(
      JSON.parse(localStorage.getItem(PANE_WIDTHS_STORAGE_KEY) ?? "null"),
    );
  } catch {
    return DEFAULT_PANE_WIDTHS;
  }
}

export function savePaneWidths(widths: PaneWidths): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(PANE_WIDTHS_STORAGE_KEY, JSON.stringify(widths));
  } catch {
    // 存储不可用时只影响跨启动记忆，不妨碍本次会话拖动。
  }
}

/** 当前窗口宽度下，展开状态的服务栏最大可用宽度（给 Topic 与报文区留最小值）。 */
export function maxSidebarWidthFor(availableWidth: number): number {
  return clamp(
    Math.floor(availableWidth - MIN_TOPIC_WIDTH - MIN_MESSAGE_WIDTH),
    MIN_SIDEBAR_WIDTH,
    MAX_SIDEBAR_WIDTH,
  );
}

/** 当前窗口宽度与左栏下，Topic 栏最大可用宽度（给报文区留最小值）。 */
export function maxTopicWidthFor(
  availableWidth: number,
  sidebarWidth: number,
  sidebarCollapsed: boolean,
): number {
  const leftWidth = sidebarCollapsed ? COLLAPSED_SIDEBAR_WIDTH : sidebarWidth;
  return clamp(
    Math.floor(availableWidth - leftWidth - MIN_MESSAGE_WIDTH),
    MIN_TOPIC_WIDTH,
    MAX_TOPIC_WIDTH,
  );
}

/**
 * 把任意期望宽度夹到当前窗口允许的范围。
 * 折叠服务栏时只显示 52px 轨道，但仍保留用户展开后的宽度偏好。
 */
export function clampPaneWidths(
  widths: PaneWidths,
  availableWidth: number,
  sidebarCollapsed: boolean,
): PaneWidths {
  const sidebarWidth = clamp(
    Math.round(widths.sidebarWidth),
    MIN_SIDEBAR_WIDTH,
    maxSidebarWidthFor(availableWidth),
  );
  const topicWidth = clamp(
    Math.round(widths.topicWidth),
    MIN_TOPIC_WIDTH,
    maxTopicWidthFor(availableWidth, sidebarWidth, sidebarCollapsed),
  );
  return { sidebarWidth, topicWidth };
}

export function samePaneWidths(a: PaneWidths, b: PaneWidths): boolean {
  return a.sidebarWidth === b.sidebarWidth && a.topicWidth === b.topicWidth;
}
