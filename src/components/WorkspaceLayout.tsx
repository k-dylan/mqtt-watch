import { memo } from "react";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";
import {
  COLLAPSED_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MIN_TOPIC_WIDTH,
} from "@/lib/pane-layout";
import { usePaneWidths } from "@/hooks/usePaneWidths";
import { ConnectionsSidebar } from "@/features/connections/ConnectionsSidebar";
import { TopicSidebar } from "@/features/topics/TopicSidebar";
import { MessageArea } from "@/features/messages/MessageArea";
import { PaneResizer } from "./PaneResizer";

// 拖动只改变分隔线两侧的栏宽；报文区没有 props 变化，不必随拖动重渲染。
const MemoMessageArea = memo(MessageArea);

/**
 * 三栏工作区：服务栏与 Topic 栏有明确宽度，报文区吃掉剩余宽度。
 * 分隔条是绝对定位的命中区，不占额外布局宽度；折叠服务栏时隐藏其分隔条。
 */
export function WorkspaceLayout() {
  const t = useT();
  const sidebarCollapsed = useApp((s) => s.sidebarCollapsed);
  const {
    containerRef,
    sidebarWidth,
    topicWidth,
    sidebarMax,
    topicMax,
    setSidebarWidth,
    setTopicWidth,
    resetPaneWidths,
  } = usePaneWidths(sidebarCollapsed);
  const visibleSidebarWidth = sidebarCollapsed
    ? COLLAPSED_SIDEBAR_WIDTH
    : sidebarWidth;

  return (
    <main
      ref={containerRef}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      <ConnectionsSidebar width={visibleSidebarWidth} />
      {!sidebarCollapsed && (
        <PaneResizer
          left={visibleSidebarWidth}
          width={sidebarWidth}
          min={MIN_SIDEBAR_WIDTH}
          max={sidebarMax}
          label={t("调整服务栏宽度")}
          controls="services-pane"
          onResize={setSidebarWidth}
          onReset={resetPaneWidths}
        />
      )}
      <TopicSidebar width={topicWidth} />
      <PaneResizer
        left={visibleSidebarWidth + topicWidth}
        width={topicWidth}
        min={MIN_TOPIC_WIDTH}
        max={topicMax}
        label={t("调整 Topic 栏宽度")}
        controls="topics-pane"
        onResize={setTopicWidth}
        onReset={resetPaneWidths}
      />
      <MemoMessageArea />
    </main>
  );
}
