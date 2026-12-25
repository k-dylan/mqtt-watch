import {
  ArrowDownToLine,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Loader2,
  Pause,
  Send,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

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
  const sendPanelOpen = useApp((s) => s.sendPanelOpen);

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
      <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
      <Button
        size="xs"
        variant="outline"
        aria-expanded={sendPanelOpen}
        aria-controls="send-panel"
        title={
          sendPanelOpen
            ? "收起底部发送报文区（已填写内容会保留）"
            : "打开底部报文发送区，编辑并手动发送一条 MQTT 报文"
        }
        onClick={() => useApp.getState().toggleSendPanel()}
        className={cn(
          "h-[22px] shrink-0 gap-1 border-primary-border px-1.5 text-[10.5px] text-primary hover:bg-primary-soft hover:text-primary",
          sendPanelOpen && "bg-primary-soft",
        )}
      >
        <Send className="size-3" />
        {sendPanelOpen ? "收起发送区" : "发送报文"}
        {sendPanelOpen ? (
          <ChevronDown className="size-3" />
        ) : (
          <ChevronUp className="size-3" />
        )}
      </Button>
    </footer>
  );
}
