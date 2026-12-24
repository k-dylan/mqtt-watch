/**
 * 报文表格列定义与显隐偏好的本地存储。
 *
 * Topic 是列表的锚点列，始终显示；其余列均可隐藏。隐藏列后，剩余列
 * 直接共享全部可用宽度，所以 Topic / Payload 会自然获得更多空间。
 */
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
  label: string;
  template: string;
};

export type OptionalMessageColumnDefinition = MessageColumnDefinition & {
  id: OptionalMessageColumnId;
};

export const MESSAGE_COLUMNS: readonly MessageColumnDefinition[] = [
  { id: "time", label: "时间", template: "92px" },
  { id: "service", label: "服务", template: "minmax(72px,1.7fr)" },
  { id: "topic", label: "Topic", template: "minmax(110px,2.9fr)" },
  { id: "category", label: "分类", template: "minmax(64px,1.4fr)" },
  { id: "qos", label: "QoS", template: "26px" },
  { id: "retain", label: "Retain", template: "42px" },
  { id: "payload", label: "Payload", template: "minmax(88px,2.6fr)" },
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
): string {
  return columns.map((column) => column.template).join(" ");
}
