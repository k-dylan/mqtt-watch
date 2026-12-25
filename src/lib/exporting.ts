import { save } from "@tauri-apps/plugin-dialog";
import { isMockMode, isTauriRuntime } from "./ipc";
import type {
  Category,
  CategoryMode,
  ConnectionRecord,
  ExportFilters,
  ExportFormat,
  TopicFilter,
} from "./types";
import { topicFilterToText } from "./topic-filter";
import { t } from "./i18n";

export type ExportFilterContext = {
  connectionFilter: string | null;
  topicFilter: TopicFilter | null;
  categoryMode: CategoryMode;
  categoryIds: string[];
  keyword: string;
  connections: ConnectionRecord[];
  categories: Category[];
};

/**
 * 当前筛选的快照（供 export_messages 的 filters 字段）。
 * 始终包含全部 8 个键；无值用 null / 空数组 / 空串表示。
 */
export function buildExportFilters(ctx: ExportFilterContext): ExportFilters {
  const connection =
    ctx.connectionFilter !== null
      ? ctx.connections.find((c) => c.id === ctx.connectionFilter) ?? null
      : null;
  const categoryIds =
    ctx.categoryMode === "custom"
      ? ctx.categoryIds.filter((id) => ctx.categories.some((c) => c.id === id))
      : [];
  const categoryNames = categoryIds
    .map((id) => ctx.categories.find((c) => c.id === id)?.name)
    .filter((name): name is string => typeof name === "string");

  return {
    connectionId: connection ? connection.id : null,
    connectionName: connection ? connection.name : null,
    categoryMode: ctx.categoryMode,
    categoryIds,
    categoryNames,
    topic: topicFilterToText(ctx.topicFilter),
    keyword: ctx.keyword.trim(),
  };
}

/** save 对话框返回的路径若缺少扩展名则补全（后端按传入 path 原样写入）。 */
export function ensureExportExtension(path: string, format: ExportFormat): string {
  const trimmed = path.trim();
  if (trimmed.toLowerCase().endsWith(`.${format}`)) return trimmed;
  return `${trimmed}.${format}`;
}

/**
 * 打开系统保存对话框选择导出位置；返回 null 表示用户取消。
 * 仅 dev 的 `?mock=1` 浏览器走查会走 prompt 占位（不会真实写盘，改由浏览器下载）。
 */
export async function chooseExportPath(
  format: ExportFormat,
  defaultFilename: string,
): Promise<string | null> {
  if (isMockMode()) {
    const guess = window.prompt(
      t("演示模式（?mock=1）：输入导出文件名。不会真的写入磁盘，将触发浏览器下载。"),
      defaultFilename,
    );
    if (guess === null) return null;
    const name = guess.trim() || defaultFilename;
    return ensureExportExtension(name, format);
  }
  if (!isTauriRuntime()) {
    throw new Error(t("未检测到 Tauri 运行环境，无法打开系统保存对话框。"));
  }
  const path = await save({
    title: t("导出报文"),
    defaultPath: defaultFilename,
    filters: [
      {
        name: format === "json" ? t("JSON 文件") : t("CSV 文件"),
        extensions: [format],
      },
    ],
  });
  if (!path) return null;
  return ensureExportExtension(path, format);
}
