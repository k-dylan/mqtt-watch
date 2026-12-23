import { Hash, Loader2, X } from "lucide-react";
import { StatusDot } from "@/components/StatusDot";
import { useApp } from "@/lib/store";
import {
  effectiveStatus,
  formatNumber,
  statusLabel,
  STATUS_TEXT_CLASS,
} from "@/lib/format";
import { topicFilterToText } from "@/lib/topic-filter";
import { cn } from "@/lib/utils";
import { useMessageScope } from "./useMessageScope";

/** 报文区头部：范围标题、运行状态 / 已连接数、同步中提示、计数与 topic 筛选标签。 */
export function MessageHeader({
  visibleCount,
  scopedCount,
}: {
  visibleCount: number;
  scopedCount: number;
}) {
  const { connections, runtimes, activeConnection, connectedCount } = useMessageScope();
  const topicFilter = useApp((s) => s.topicFilter);
  const syncing = useApp((s) => s.syncing);
  const resuming = useApp((s) => s.resuming);

  const title = activeConnection
    ? activeConnection.name || "未命名服务"
    : "全部服务";
  const singleRuntime = activeConnection ? runtimes[activeConnection.id] : undefined;

  return (
    <header className="flex shrink-0 flex-col gap-1 border-b border-border bg-panel px-4 pb-2.5 pt-3">
      <div className="flex min-w-0 items-center gap-2">
        <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
          {title}
        </h1>
        {activeConnection ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-[2px] text-[10.5px] font-medium",
              STATUS_TEXT_CLASS[effectiveStatus(singleRuntime)],
            )}
            title={singleRuntime?.error ?? undefined}
          >
            <StatusDot runtime={singleRuntime} size="sm" />
            {statusLabel(singleRuntime)}
          </span>
        ) : connections.length > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-[2px] text-[10.5px] text-muted-foreground">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                connectedCount > 0
                  ? "bg-[var(--status-connected)]"
                  : "bg-[var(--status-offline)]",
              )}
            />
            {connectedCount} / {connections.length} 已连接
          </span>
        ) : null}

        <div className="flex-1" />

        {(syncing || resuming) && (
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            {resuming ? "正在同步暂停期间的报文…" : "同步中…"}
          </span>
        )}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
        <span className="tabular-nums">
          {activeConnection
            ? `显示 ${formatNumber(visibleCount)} / ${formatNumber(scopedCount)} 条报文`
            : `显示 ${formatNumber(visibleCount)} / ${formatNumber(scopedCount)} 条报文 · ${connections.length} 个服务`}
        </span>
        {topicFilter && (
          <span className="inline-flex min-w-0 items-center gap-1 rounded border border-primary-border bg-primary-soft px-1.5 py-px text-[10px] text-primary">
            <Hash className="size-2.5 shrink-0" />
            <span
              className="max-w-[220px] truncate font-mono"
              title={`当前 topic 筛选：${topicFilterToText(topicFilter)}`}
            >
              {topicFilterToText(topicFilter)}
            </span>
            <button
              type="button"
              aria-label="清除 topic 筛选"
              onClick={() => useApp.getState().setTopicFilter(null)}
              className="-mr-0.5 inline-flex size-3.5 items-center justify-center rounded outline-none transition-colors hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring/45"
            >
              <X className="size-2.5" />
            </button>
          </span>
        )}
      </div>
    </header>
  );
}
