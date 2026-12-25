import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  Download,
  FileJson,
  FileSpreadsheet,
  Loader2,
} from "lucide-react";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { useVisibleMessages } from "@/hooks/useMessages";
import { filterMessages } from "@/lib/filter";
import { api } from "@/lib/ipc";
import {
  buildExportFilters,
  chooseExportPath,
} from "@/lib/exporting";
import { exportFilename, formatNumber } from "@/lib/format";
import { topicFilterToText } from "@/lib/topic-filter";
import { handleRadioGroupKeyDown } from "@/lib/a11y";
import { cn, errorMessage } from "@/lib/utils";
import { useT, type MessageKey } from "@/lib/i18n";
import type { ExportFormat } from "@/lib/types";

const FORMAT_OPTIONS: {
  value: ExportFormat;
  title: string;
  descKey: MessageKey;
  icon: typeof FileJson;
}[] = [
  {
    value: "json",
    title: "JSON",
    descKey: "完整原始与处理字段，并附带筛选快照。",
    icon: FileJson,
  },
  {
    value: "csv",
    title: "CSV",
    descKey: "带 UTF-8 BOM 与 CRLF，适合 Excel / Numbers。",
    icon: FileSpreadsheet,
  },
];

export function ExportDialog() {
  const t = useT();
  const visible = useVisibleMessages();
  const connections = useApp((s) => s.connections);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const categories = useApp((s) => s.categories);
  const categoryMode = useApp((s) => s.categoryMode);
  const categoryIds = useApp((s) => s.categoryIds);
  const topicFilter = useApp((s) => s.topicFilter);
  const keyword = useApp((s) => s.keyword);

  const [format, setFormat] = useState<ExportFormat>("json");
  const [stamp] = useState(() => new Date());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const filename = useMemo(() => exportFilename(format, stamp), [format, stamp]);

  const connectionSummary = connectionFilter
    ? connections.find((c) => c.id === connectionFilter)?.name ?? t("未知服务")
    : t("全部服务");
  const categorySummary =
    categoryMode === "all"
      ? t("全部")
      : categoryMode === "uncategorized"
        ? t("未分类")
        : categoryIds
            .map((id) => categories.find((c) => c.id === id)?.name)
            .filter((n): n is string => Boolean(n))
            .join(t("、")) || t("无");
  const topicSummary = topicFilter
    ? topicFilterToText(topicFilter) ?? t("全部")
    : t("全部 topic");
  const keywordSummary = keyword.trim() || t("无");

  const close = () => {
    if (pending) return;
    useApp.getState().closeDialog();
  };

  const handleExport = async () => {
    if (pending) return;
    setError(null);
    setNote(null);

    // 先确认点击导出时仍有结果（空结果不打开系统保存对话框）。
    const store = useApp.getState();
    const currentVisible = filterMessages(store.messages, {
      connectionFilter: store.connectionFilter,
      topicFilter: store.topicFilter,
      categoryMode: store.categoryMode,
      categoryIds: store.categoryIds,
      keyword: store.keyword,
    });
    if (currentVisible.length === 0) {
      setError(t("当前筛选结果为空，没有可导出的报文。"));
      return;
    }

    setPending(true);
    try {
      const path = await chooseExportPath(format, filename);
      if (path === null) {
        // 用户取消保存对话框：不调用导出，也不提示成功。
        setNote(t("已取消选择保存位置，未生成文件。"));
        return;
      }
      // 保存路径选定后、调用 export_messages 之前再取一次当前可见快照：
      // 系统保存对话框可能停留数秒，期间新报文到达会把旧 id 顶出后端缓冲（每连接上限），
      // 这里尽量保证传入的 messageIds 仍在后端缓冲内，顺序仍为列表显示顺序。
      const latest = useApp.getState();
      const latestVisible = filterMessages(latest.messages, {
        connectionFilter: latest.connectionFilter,
        topicFilter: latest.topicFilter,
        categoryMode: latest.categoryMode,
        categoryIds: latest.categoryIds,
        keyword: latest.keyword,
      });
      if (latestVisible.length === 0) {
        setError(t("当前筛选结果为空，没有可导出的报文。"));
        return;
      }
      const filters = buildExportFilters({
        connectionFilter: latest.connectionFilter,
        topicFilter: latest.topicFilter,
        categoryMode: latest.categoryMode,
        categoryIds: latest.categoryIds,
        keyword: latest.keyword,
        connections: latest.connections,
        categories: latest.categories,
      });
      await api.exportMessages({
        format,
        path,
        messageIds: latestVisible.map((m) => m.id),
        filters,
      });
      toast.success(t("已导出 {count} 条报文", { count: latestVisible.length }), {
        description: path,
      });
      useApp.getState().closeDialog();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      toast.error(t("导出失败"), { description: message });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-w-[500px]" hideClose={pending}>
        <DialogHeader>
          <DialogTitle>{t("导出报文")}</DialogTitle>
          <DialogDescription>
            {t("导出当前筛选后的可见报文，顺序与列表一致；保存位置与文件名由系统对话框选择。")}
          </DialogDescription>
        </DialogHeader>

        <DialogBody>
          {/* 格式选择 */}
          <div
            role="radiogroup"
            aria-label={t("导出格式")}
            onKeyDown={handleRadioGroupKeyDown}
            className="grid grid-cols-2 gap-2"
          >
            {FORMAT_OPTIONS.map((option) => {
              const Icon = option.icon;
              const active = format === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={pending}
                  onClick={() => {
                    setFormat(option.value);
                    setError(null);
                    setNote(null);
                  }}
                  className={cn(
                    "relative flex items-start gap-2.5 rounded-lg border p-3 pr-7 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45 disabled:opacity-60",
                    active
                      ? "border-primary bg-primary-soft"
                      : "border-border bg-surface hover:border-border-strong hover:bg-surface-2",
                  )}
                >
                  <span
                    className={cn(
                      "mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border",
                      active
                        ? "border-primary-border bg-surface text-primary"
                        : "border-border bg-surface-2 text-muted-foreground",
                    )}
                  >
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-12 font-semibold text-foreground">
                      {option.title}
                    </span>
                    <span className="mt-0.5 block text-10-5 leading-relaxed text-muted-foreground">
                      {t(option.descKey)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "absolute right-2.5 top-2.5 flex size-4 items-center justify-center rounded-full border",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border-strong bg-surface",
                    )}
                  >
                    {active && <Check className="size-2.5" strokeWidth={3} />}
                  </span>
                </button>
              );
            })}
          </div>

          {/* 导出范围摘要 */}
          <div className="mt-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
            <div className="flex items-center justify-between text-11-5">
              <span className="text-muted-foreground">{t("将导出")}</span>
              <span className="font-medium tabular-nums text-foreground">
                {t("{count} 条报文", { count: formatNumber(visible.length) })}
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-[72px_minmax(0,1fr)] gap-x-2 gap-y-1 text-10-5 leading-relaxed">
              <dt className="text-faint">{t("连接")}</dt>
              <dd className="truncate text-muted-foreground" title={connectionSummary}>
                {connectionSummary}
              </dd>
              <dt className="text-faint">{t("分类")}</dt>
              <dd className="truncate text-muted-foreground" title={categorySummary}>
                {categorySummary}
              </dd>
              <dt className="text-faint">{t("topic")}</dt>
              <dd className="truncate font-mono text-muted-foreground" title={topicSummary}>
                {topicSummary}
              </dd>
              <dt className="text-faint">{t("关键字")}</dt>
              <dd className="truncate text-muted-foreground" title={keywordSummary}>
                {keywordSummary}
              </dd>
            </dl>
          </div>

          <div className="mt-3 flex items-center gap-2 rounded-md border border-dashed border-border-strong px-3 py-2">
            <span className="shrink-0 text-10-5 text-faint">{t("默认文件名")}</span>
            <span
              className="min-w-0 flex-1 truncate font-mono text-11 text-foreground"
              title={filename}
            >
              {filename}
            </span>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-3 flex items-start gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-11-5 text-destructive"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          )}
          {note && <p className="mt-2.5 text-10-5 text-muted-foreground">{note}</p>}

          <p className="mt-2.5 text-10 leading-relaxed text-faint">
            {t(
              "JSON 保留完整原始 payload（Base64）、处理结果与筛选快照；CSV 带 UTF-8 BOM 与 CRLF。导出不包含密码。若系统对话框返回的路径缺少扩展名，会自动补全 .{format}。",
              { format },
            )}
          </p>
        </DialogBody>

        <DialogFooter>
          <span className="hidden text-10 text-faint sm:inline">
            {t("由系统保存对话框选择位置")}
          </span>
          <div className="flex-1" />
          <Button variant="outline" size="sm" onClick={close} disabled={pending}>
            {t("取消")}
          </Button>
          <Button
            size="sm"
            onClick={() => void handleExport()}
            disabled={pending || visible.length === 0}
            title={
              visible.length === 0
                ? t("当前筛选结果为空，没有可导出的报文")
                : undefined
            }
          >
            {pending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Download className="size-3.5" />
            )}
            {pending ? t("正在导出…") : t("选择保存位置并导出")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
