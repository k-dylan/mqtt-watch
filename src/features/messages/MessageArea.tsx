import { useEffect } from "react";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";
import { useScopedMessages, useVisibleMessages } from "@/hooks/useMessages";
import { CategoryStrip } from "@/features/categories/CategoryStrip";
import { MessageAlerts, MessagePausedBar } from "./MessageAlerts";
import { MessageDetailSheet } from "./MessageDetailSheet";
import { MessageEmptyArea } from "./MessageEmptyArea";
import { MessageHeader } from "./MessageHeader";
import { MessageStatusBar } from "./MessageStatusBar";
import { MessageTable } from "./MessageTable";
import { MessageToolbar } from "./MessageToolbar";
import { SendPanel } from "./SendPanel";
import { useFollowLatest } from "./useFollowLatest";
import { useMessageColumns } from "./useMessageColumns";

/**
 * 报文区主组件：只做布局组合 + 选中导航 / 失效清理。
 * 头部、告警条、空状态、状态栏、自动跟随逻辑分别在各自模块。
 */
export function MessageArea() {
  const t = useT();
  const visible = useVisibleMessages();
  const scoped = useScopedMessages();
  const messagesStatus = useApp((s) => s.messagesStatus);
  const selectedMessageId = useApp((s) => s.selectedMessageId);
  const hasConnections = useApp((s) => s.connections.length > 0);
  const columnControls = useMessageColumns();

  const {
    follow,
    unseenCount,
    filterSignature,
    onLeaveBottom,
    onReachBottom,
    onReturnToLatest,
  } = useFollowLatest(visible);

  // 选中项不在当前可见结果中（筛选变化 / 被淘汰 / 被清空）→ 关闭详情并清除选中
  useEffect(() => {
    if (selectedMessageId == null) return;
    if (!visible.some((m) => m.id === selectedMessageId)) {
      useApp.getState().selectMessage(null);
    }
  }, [visible, selectedMessageId]);

  const navigateSelection = (delta: number) => {
    if (visible.length === 0) return;
    const currentIndex =
      selectedMessageId == null
        ? -1
        : visible.findIndex((m) => m.id === selectedMessageId);
    let next: number;
    if (currentIndex < 0) next = delta > 0 ? 0 : visible.length - 1;
    else next = Math.min(visible.length - 1, Math.max(0, currentIndex + delta));
    const target = visible[next];
    if (target && target.id !== selectedMessageId) {
      useApp.getState().selectMessage(target.id, true);
    }
  };

  // 载入中 / 载入失败 / 尚无服务时也走空状态；只有 ready 且有可见报文才渲染表格。
  const showTable = messagesStatus === "ready" && visible.length > 0 && hasConnections;

  return (
    <section aria-label={t("报文")} className="flex min-w-0 flex-1 flex-col bg-panel">
      <MessageHeader visibleCount={visible.length} scopedCount={scoped.length} />

      <MessageAlerts />

      {/* 工具栏 + 分类筛选 */}
      <div className="shrink-0 border-b border-border bg-panel">
        <MessageToolbar
          visibleCount={visible.length}
          scopedCount={scoped.length}
          columnControls={columnControls}
        />
        <CategoryStrip />
      </div>

      <MessagePausedBar />

      {/* 主体：虚拟表格 / 空状态 */}
      <div data-message-list className="flex min-h-0 flex-1 flex-col">
        {showTable ? (
          <MessageTable
            visible={visible}
            filterSignature={filterSignature}
            follow={follow}
            unseenCount={unseenCount}
            onLeaveBottom={onLeaveBottom}
            onReachBottom={onReachBottom}
            onReturnToLatest={onReturnToLatest}
            hiddenColumns={columnControls.hiddenColumns}
          />
        ) : (
          <MessageEmptyArea scopedCount={scoped.length} />
        )}
      </div>

      <SendPanel />

      <MessageStatusBar
        follow={follow}
        unseenCount={unseenCount}
        visibleCount={visible.length}
        scopedCount={scoped.length}
      />

      <MessageDetailSheet onNavigate={navigateSelection} />
    </section>
  );
}
