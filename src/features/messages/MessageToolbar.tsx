import { useEffect } from "react";
import {
  Download,
  Loader2,
  Pause,
  Play,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useApp } from "@/lib/store";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { MessageColumnSettings } from "./MessageColumnSettings";
import type { MessageColumnControls } from "./useMessageColumns";

/**
 * 报文工具栏：搜索（150ms 防抖）、暂停/恢复、清空（二次确认）、导出。
 * 暂停只冻结前端视图与滚动；恢复时由 store 重新 get_messages 同步。
 */
export function MessageToolbar({
  visibleCount,
  scopedCount,
  columnControls,
}: {
  visibleCount: number;
  scopedCount: number;
  columnControls: MessageColumnControls;
}) {
  const t = useT();
  const keywordInput = useApp((s) => s.keywordInput);
  const paused = useApp((s) => s.paused);
  const pausedCount = useApp((s) => s.pausedCount);
  const resuming = useApp((s) => s.resuming);
  const messagesStatus = useApp((s) => s.messagesStatus);

  // 关键字防抖约 150ms：输入停顿后才真正应用筛选。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      useApp.getState().applyKeyword(keywordInput);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [keywordInput]);

  const clearKeyword = () => {
    useApp.getState().setKeywordInput("");
    useApp.getState().applyKeyword("");
  };

  const ready = messagesStatus === "ready";

  const openClearConfirm = () => {
    const state = useApp.getState();
    const scopeId = state.connectionFilter;
    const conn = scopeId ? state.connections.find((c) => c.id === scopeId) : null;
    const count = scopeId
      ? state.messages.filter((m) => m.connectionId === scopeId).length
      : state.messages.length;
    const title = conn
      ? t("清空「{name}」的报文？", { name: conn.name })
      : t("清空全部服务的报文？");
    const description = conn
      ? t(
          "将清空「{name}」的 {count} 条报文。\n\n仅清空该服务本次运行的报文缓冲，不影响连接状态、订阅与分类；清空后无法恢复。",
          { name: conn.name, count: formatNumber(count) },
        )
      : t(
          "将清空全部服务的 {count} 条报文（当前范围为「全部服务」）。\n\n仅清空本次运行的报文缓冲，不影响连接状态、订阅与分类；清空后无法恢复。",
          { count: formatNumber(count) },
        );
    state.openConfirm({
      title,
      description,
      confirmLabel: t("清空报文"),
      destructive: true,
      onConfirm: async () => {
        await useApp.getState().clearMessages();
      },
    });
  };

  const clearDisabled = !ready || scopedCount === 0;
  const clearTitle = !ready
    ? t("报文尚未载入完成")
    : scopedCount === 0
      ? useApp.getState().connectionFilter
        ? t("当前服务还没有可清空的报文")
        : t("还没有可清空的报文")
      : t("清空当前连接范围内的报文缓冲（会二次确认）");

  const exportDisabled = !ready || visibleCount === 0;
  const exportTitle = !ready
    ? t("报文尚未载入完成")
    : visibleCount === 0
      ? t("当前筛选结果为空，没有可导出的报文")
      : t("导出当前筛选结果（JSON / CSV）");

  return (
    <div className="flex shrink-0 items-center gap-2 px-4 pb-2 pt-2.5">
      <div className="relative min-w-0 flex-1 max-w-[380px]">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={keywordInput}
          onChange={(event) => useApp.getState().setKeywordInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              clearKeyword();
            }
          }}
          placeholder={t("搜索 topic 或 payload…")}
          aria-label={t("搜索 topic 或 payload")}
          spellCheck={false}
          autoComplete="off"
          className="h-8 min-w-[140px] pl-8 pr-8 text-11-5"
        />
        {keywordInput.length > 0 && (
          <button
            type="button"
            aria-label={t("清除搜索关键字")}
            onClick={clearKeyword}
            className="absolute right-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>

      <div className="flex-1" />

      <MessageColumnSettings {...columnControls} />

      {paused && (
        <span
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-warn-border bg-warn-soft px-2 py-[3px] text-10-5 font-medium text-warn"
          role="status"
        >
          <Pause className="size-3" />
          {t("暂停期间 {count} 条", { count: formatNumber(pausedCount) })}
        </span>
      )}

      <Button
        size="sm"
        variant="outline"
        aria-pressed={paused}
        disabled={!ready || resuming}
        title={
          paused
            ? t("恢复并重新获取快照，补齐暂停期间的报文")
            : t("暂停列表刷新与滚动（后台继续接收并写入缓冲）")
        }
        onClick={() => {
          if (paused) void useApp.getState().resumeFeed();
          else useApp.getState().pauseFeed();
        }}
        className={cn(
          "h-7 min-w-[66px]",
          paused &&
            "border-warn-border bg-warn-soft text-warn hover:bg-warn-soft hover:text-warn",
        )}
      >
        {resuming ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : paused ? (
          <Play className="size-3.5" />
        ) : (
          <Pause className="size-3.5" />
        )}
        {resuming ? t("同步中…") : paused ? t("恢复") : t("暂停")}
      </Button>

      <Button
        size="sm"
        variant="ghost"
        disabled={clearDisabled}
        title={clearTitle}
        onClick={openClearConfirm}
        className="h-7 hover:bg-destructive-soft hover:text-destructive"
      >
        <Trash2 className="size-3.5" />
        {t("清空")}
      </Button>

      <Button
        size="sm"
        disabled={exportDisabled}
        title={exportTitle}
        onClick={() => useApp.getState().openExportDialog()}
        className="h-7"
      >
        <Download className="size-3.5" />
        {t("导出")}
      </Button>
    </div>
  );
}
