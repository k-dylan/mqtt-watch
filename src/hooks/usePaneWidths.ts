import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_PANE_WIDTHS,
  clampPaneWidths,
  loadPaneWidths,
  maxSidebarWidthFor,
  maxTopicWidthFor,
  samePaneWidths,
  savePaneWidths,
  type PaneWidths,
} from "@/lib/pane-layout";

function viewportWidth(): number {
  return typeof window === "undefined" ? 1440 : Math.floor(window.innerWidth);
}

/**
 * 三栏宽度状态。
 * - 持久化到 localStorage；窗口变窄时收敛，保证报文区不被挤没。
 * - 只在指针拖动时调用 setter，纯函数 clamp 在 pane-layout.ts 中可单独测试。
 */
export function usePaneWidths(sidebarCollapsed: boolean) {
  const containerRef = useRef<HTMLElement>(null);
  const [availableWidth, setAvailableWidth] = useState(viewportWidth);
  const [desiredWidths, setDesiredWidths] = useState<PaneWidths>(() =>
    clampPaneWidths(loadPaneWidths(), viewportWidth(), sidebarCollapsed),
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const width = Math.floor(el.getBoundingClientRect().width);
      if (width > 0) setAvailableWidth(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const paneWidths = useMemo(
    () => clampPaneWidths(desiredWidths, availableWidth, sidebarCollapsed),
    [desiredWidths, availableWidth, sidebarCollapsed],
  );

  // 窗口尺寸 / 折叠态变化后，把状态也收敛到同一组约束内。
  useEffect(() => {
    setDesiredWidths((previous) => {
      const next = clampPaneWidths(previous, availableWidth, sidebarCollapsed);
      return samePaneWidths(previous, next) ? previous : next;
    });
  }, [availableWidth, sidebarCollapsed]);

  useEffect(() => {
    savePaneWidths(paneWidths);
  }, [paneWidths]);

  const setSidebarWidth = useCallback(
    (next: number) => {
      setDesiredWidths((previous) =>
        clampPaneWidths(
          { ...previous, sidebarWidth: next },
          availableWidth,
          sidebarCollapsed,
        ),
      );
    },
    [availableWidth, sidebarCollapsed],
  );

  const setTopicWidth = useCallback(
    (next: number) => {
      setDesiredWidths((previous) =>
        clampPaneWidths(
          { ...previous, topicWidth: next },
          availableWidth,
          sidebarCollapsed,
        ),
      );
    },
    [availableWidth, sidebarCollapsed],
  );

  const resetPaneWidths = useCallback(() => {
    setDesiredWidths(
      clampPaneWidths(DEFAULT_PANE_WIDTHS, availableWidth, sidebarCollapsed),
    );
  }, [availableWidth, sidebarCollapsed]);

  return {
    containerRef,
    sidebarWidth: paneWidths.sidebarWidth,
    topicWidth: paneWidths.topicWidth,
    sidebarMax: maxSidebarWidthFor(availableWidth),
    topicMax: maxTopicWidthFor(
      availableWidth,
      paneWidths.sidebarWidth,
      sidebarCollapsed,
    ),
    setSidebarWidth,
    setTopicWidth,
    resetPaneWidths,
  };
}
