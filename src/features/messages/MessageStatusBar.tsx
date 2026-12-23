import { ArrowDownToLine, ArrowUp, Loader2, Pause } from "lucide-react";
import { useApp } from "@/lib/store";
import { formatNumber } from "@/lib/format";

/** 报文区底部状态栏：跟随 / 暂停 / 未跟随计数、关键字、可见条数与每连接上限。 */
export function MessageStatusBar({
  follow,
  unseenCount,
  visibleCount,
  scopedCount,
}: {
  follow: boolean;
  unseenCount: number;
  visibleCount: number;
  scopedCount: number;
}) {
  const messagesStatus = useApp((s) => s.messagesStatus);
  const paused = useApp((s) => s.paused);
  const pausedCount = useApp((s) => s.pausedCount);
  const keyword = useApp((s) => s.keyword);
  const limit = useApp((s) => s.preferences.messageLimitPerConnection);

  return (
    <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-statusbar px-3 text-[10.5px] text-muted-foreground">
      {messagesStatus === "loading" ? (
        <span className="flex items-center gap-1.5">
          <Loader2 className="size-3 animate-spin" />
          正在载入报文…
        </span>
      ) : paused ? (
        <span className="flex items-center gap-1.5 font-medium text-warn">
          <Pause className="size-3" />
          已暂停 · 暂停期间 {formatNumber(pausedCount)} 条
        </span>
      ) : follow ? (
        <span className="flex items-center gap-1.5">
          <ArrowDownToLine className="size-3" />
          自动跟随最新
        </span>
      ) : (
        <span className="flex items-center gap-1.5">
          <ArrowUp className="size-3" />
          {unseenCount > 0
            ? `已向上滚动 · ${formatNumber(unseenCount)} 条新报文未跟随`
            : "已向上滚动 · 未跟随新报文"}
        </span>
      )}
      <span className="flex-1" />
      {keyword.trim().length > 0 && (
        <span className="hidden max-w-[200px] truncate text-faint sm:inline">
          关键字：“{keyword.trim()}”
        </span>
      )}
      <span className="tabular-nums">
        显示 {formatNumber(visibleCount)} / {formatNumber(scopedCount)} 条
      </span>
      <span className="text-faint" aria-hidden="true">
        ·
      </span>
      <span className="tabular-nums">每连接上限 {formatNumber(limit)} 条</span>
    </footer>
  );
}
