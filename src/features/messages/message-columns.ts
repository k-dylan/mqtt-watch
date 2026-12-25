/**
 * 报文表格列定义与显隐偏好的本地存储。
 *
 * Topic 是列表的锚点列，始终显示；其余列均可隐藏。隐藏列后，剩余列
 * 直接共享全部可用宽度，所以 Topic / Payload 会自然获得更多空间。
 */
import type { MessageKey } from "@/lib/i18n";

export type OptionalMessageColumnId =
  | "time"
  | "service"
  | "category"
  | "qos"
  | "retain"
  | "payload";

export type MessageColumnId = "topic" | OptionalMessageColumnId;

export type MessageColumnDefinition = {
  id: MessageColumnId;
  labelKey: MessageKey;
  template: string;
};

export type OptionalMessageColumnDefinition = MessageColumnDefinition & {
  id: OptionalMessageColumnId;
};

export const MESSAGE_COLUMNS: readonly MessageColumnDefinition[] = [
  { id: "time", labelKey: "时间", template: "92px" },
  { id: "service", labelKey: "服务", template: "minmax(72px,1.7fr)" },
  { id: "topic", labelKey: "Topic", template: "minmax(110px,2.9fr)" },
  { id: "category", labelKey: "分类", template: "minmax(64px,1.4fr)" },
  { id: "qos", labelKey: "QoS", template: "26px" },
  { id: "retain", labelKey: "Retain", template: "42px" },
  { id: "payload", labelKey: "Payload", template: "minmax(88px,2.6fr)" },
];

export const OPTIONAL_MESSAGE_COLUMNS: readonly OptionalMessageColumnDefinition[] =
  MESSAGE_COLUMNS.filter(
    (column): column is OptionalMessageColumnDefinition =>
      column.id !== "topic",
  );

/** 精简显示：只保留时间、Topic 与 Payload。 */
export const COMPACT_HIDDEN_COLUMNS: readonly OptionalMessageColumnId[] = [
  "service",
  "category",
  "qos",
  "retain",
];

export const COLUMN_PREFS_STORAGE_KEY = "mqtt-watch.message-columns.v1";
export const COLUMN_WIDTHS_STORAGE_KEY = "mqtt-watch.message-column-widths.v1";

/** 拖动时单列允许的最小像素宽度（列宽权重以拖动瞬间的实际像素为基准）。 */
export const MESSAGE_COLUMN_MIN_WIDTHS: Record<MessageColumnId, number> = {
  time: 64,
  service: 72,
  topic: 110,
  category: 64,
  qos: 26,
  retain: 42,
  payload: 88,
};

/**
 * 列的相对宽度权重。拖动时先量出当前实际列宽（像素）作为权重，所以首发
 * 拖动前后布局完全不变；窗口变化时列宽按比例伸缩，不会把表格撑出横向溢出。
 * 首次拖动时若有隐藏列，用默认 1440 宽度下的近似像素值作为其权重。
 */
export type MessageColumnWidths = Record<MessageColumnId, number>;

export const DEFAULT_MESSAGE_COLUMN_WIDTHS: MessageColumnWidths = {
  time: 92,
  service: 148,
  topic: 252,
  category: 122,
  qos: 26,
  retain: 42,
  payload: 226,
};

export const COLUMN_WIDTH_KEYBOARD_STEP = 8;

const OPTIONAL_COLUMN_IDS = new Set<string>(
  OPTIONAL_MESSAGE_COLUMNS.map((column) => column.id),
);

/** 只保留合法的可选列 id 并去重；Topic 永远不能出现在隐藏列表里。 */
export function normalizeHiddenColumns(value: unknown): OptionalMessageColumnId[] {
  if (!Array.isArray(value)) return [];
  const result = new Set<OptionalMessageColumnId>();
  for (const entry of value) {
    if (typeof entry === "string" && OPTIONAL_COLUMN_IDS.has(entry)) {
      result.add(entry as OptionalMessageColumnId);
    }
  }
  return Array.from(result);
}

export function loadHiddenColumns(): OptionalMessageColumnId[] {
  try {
    if (typeof localStorage === "undefined") return [];
    return normalizeHiddenColumns(
      JSON.parse(localStorage.getItem(COLUMN_PREFS_STORAGE_KEY) ?? "[]"),
    );
  } catch {
    return [];
  }
}

export function saveHiddenColumns(
  hiddenColumns: readonly OptionalMessageColumnId[],
): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(COLUMN_PREFS_STORAGE_KEY, JSON.stringify(hiddenColumns));
  } catch {
    // 存储不可用时只保留当前会话内的显隐状态，不影响报文列表本身。
  }
}

export function visibleMessageColumns(
  hiddenColumns: readonly OptionalMessageColumnId[],
): MessageColumnDefinition[] {
  const hidden = new Set<string>(hiddenColumns);
  return MESSAGE_COLUMNS.filter(
    (column) => column.id === "topic" || !hidden.has(column.id),
  );
}

export function gridTemplateForColumns(
  columns: readonly MessageColumnDefinition[],
  widths: MessageColumnWidths | null = null,
): string {
  return columns
    .map((column) => {
      const width = widths?.[column.id];
      return width === undefined
        ? column.template
        : `minmax(${MESSAGE_COLUMN_MIN_WIDTHS[column.id]}px, ${width}fr)`;
    })
    .join(" ");
}

/**
 * 拖动开始时把当前可见列的实际像素变为新的权重基准。
 * 精简等只显示部分列的场景：旧的总权重和当前可见像素总宽不同，需要把所有
 * 隐藏列权重同比缩放，否则重新显示隐藏列时相对比例会失真。
 */
export function captureColumnWidthsFromMeasurement(
  measured: Partial<MessageColumnWidths>,
  previous: MessageColumnWidths | null,
): MessageColumnWidths {
  const next = { ...DEFAULT_MESSAGE_COLUMN_WIDTHS, ...(previous ?? {}) };
  const visibleIds = MESSAGE_COLUMNS.map((column) => column.id).filter(
    (id) => measured[id] != null,
  );
  const measuredTotal = visibleIds.reduce((total, id) => total + measured[id]!, 0);
  const weightTotal = visibleIds.reduce((total, id) => total + next[id], 0);
  if (measuredTotal > 0 && weightTotal > 0) {
    const scale = measuredTotal / weightTotal;
    for (const column of MESSAGE_COLUMNS) {
      next[column.id] *= scale;
    }
  }
  for (const id of visibleIds) {
    next[id] = measured[id]!;
  }
  return next;
}

/** 把 localStorage 读出的列宽偏好收敛为完整的 7 列权重表；没有有效条目时返回 null。 */
export function normalizeColumnWidths(value: unknown): MessageColumnWidths | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  let hasValid = false;
  const widths = { ...DEFAULT_MESSAGE_COLUMN_WIDTHS };
  for (const column of MESSAGE_COLUMNS) {
    const width = raw[column.id];
    if (typeof width === "number" && Number.isFinite(width) && width > 0) {
      widths[column.id] = Math.round(Math.min(width, 5_000) * 100) / 100;
      hasValid = true;
    }
  }
  return hasValid ? widths : null;
}

export function loadColumnWidths(): MessageColumnWidths | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return normalizeColumnWidths(
      JSON.parse(localStorage.getItem(COLUMN_WIDTHS_STORAGE_KEY) ?? "null"),
    );
  } catch {
    return null;
  }
}

export function saveColumnWidths(widths: MessageColumnWidths | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (widths == null) {
      localStorage.removeItem(COLUMN_WIDTHS_STORAGE_KEY);
    } else {
      localStorage.setItem(COLUMN_WIDTHS_STORAGE_KEY, JSON.stringify(widths));
    }
  } catch {
    // 存储不可用时仅影响跨重启记忆，不影响本次拖动。
  }
}

/**
 * 拖动列边界：左右两列等量增减，总宽不变；夹取到两列各自的最小宽度。
 * 若窗口变窄后某列已在最小宽度以下，则以当前宽度为下限，允许向右拖回。
 */
export function resizeAdjacentColumnWidths(
  widths: MessageColumnWidths,
  leftId: MessageColumnId,
  rightId: MessageColumnId,
  delta: number,
): MessageColumnWidths {
  const left = widths[leftId];
  const right = widths[rightId];
  if (!Number.isFinite(left) || !Number.isFinite(right)) return widths;

  const minLeft = Math.min(MESSAGE_COLUMN_MIN_WIDTHS[leftId], left);
  const minRight = Math.min(MESSAGE_COLUMN_MIN_WIDTHS[rightId], right);
  const clampedDelta = Math.min(
    right - minRight,
    Math.max(minLeft - left, delta),
  );
  if (clampedDelta === 0) return widths;
  return {
    ...widths,
    [leftId]: left + clampedDelta,
    [rightId]: right - clampedDelta,
  };
}
