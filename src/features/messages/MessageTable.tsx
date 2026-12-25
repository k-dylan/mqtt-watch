import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlertTriangle, ArrowDown } from "lucide-react";
import { useApp } from "@/lib/store";
import { getMessageSummary } from "@/lib/payload";
import { formatClock, formatDateTime, formatNumber } from "@/lib/format";
import { withAlpha } from "@/lib/category-colors";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import type { Category, MessageDto } from "@/lib/types";
import {
  COLUMN_WIDTH_KEYBOARD_STEP,
  MESSAGE_COLUMN_MIN_WIDTHS,
  captureColumnWidthsFromMeasurement,
  gridTemplateForColumns,
  loadColumnWidths,
  resizeAdjacentColumnWidths,
  saveColumnWidths,
  visibleMessageColumns,
  type MessageColumnId,
  type MessageColumnDefinition,
  type MessageColumnWidths,
  type OptionalMessageColumnId,
} from "./message-columns";

export const ROW_HEIGHT = 30;

type MessageTableProps = {
  visible: MessageDto[];
  /** 任一筛选条件变化时的签名：用于触发回到最新 & 重置跟随。 */
  filterSignature: string;
  follow: boolean;
  unseenCount: number;
  onLeaveBottom: (maxId: number) => void;
  onReachBottom: () => void;
  onReturnToLatest: () => void;
  hiddenColumns: readonly OptionalMessageColumnId[];
};

export function MessageTable({
  visible,
  filterSignature,
  follow,
  unseenCount,
  onLeaveBottom,
  onReachBottom,
  onReturnToLatest,
  hiddenColumns,
}: MessageTableProps) {
  const t = useT();
  const selectedMessageId = useApp((s) => s.selectedMessageId);
  const connections = useApp((s) => s.connections);
  const categories = useApp((s) => s.categories);
  const visibleColumns = useMemo(
    () => visibleMessageColumns(hiddenColumns),
    [hiddenColumns],
  );
  const visibleColumnIds = useMemo(
    () => new Set<MessageColumnId>(visibleColumns.map((column) => column.id)),
    [visibleColumns],
  );
  const [columnWidths, setColumnWidths] = useState<MessageColumnWidths | null>(
    loadColumnWidths,
  );
  useEffect(() => {
    saveColumnWidths(columnWidths);
  }, [columnWidths]);
  const gridTemplateColumns = useMemo(
    () => gridTemplateForColumns(visibleColumns, columnWidths),
    [visibleColumns, columnWidths],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const [gutter, setGutter] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [measuredColumnWidths, setMeasuredColumnWidths] = useState<
    Partial<Record<MessageColumnId, number>>
  >({});

  const readVisibleColumnWidths = useCallback(
    (): Partial<Record<MessageColumnId, number>> => {
      const header = headerRef.current;
      if (!header) return {};
      const measured: Partial<Record<MessageColumnId, number>> = {};
      header.querySelectorAll<HTMLElement>("[data-column-id]").forEach((cell) => {
        const id = cell.dataset.columnId;
        if (id) measured[id as MessageColumnId] = cell.getBoundingClientRect().width;
      });
      return measured;
    },
    [],
  );

  // 供手柄的 aria-valuenow / 范围使用；拖动、换列或窗口缩放后重新量一次。
  useLayoutEffect(() => {
    const measure = () => setMeasuredColumnWidths(readVisibleColumnWidths());
    measure();
    const header = headerRef.current;
    if (!header) return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [readVisibleColumnWidths, visibleColumns, columnWidths]);

  // 拖动开始时以实际像素作为权重基准，隐藏列沿用上次权重 / 默认近似值。
  const captureColumnWidths = useCallback(
    (): MessageColumnWidths =>
      captureColumnWidthsFromMeasurement(readVisibleColumnWidths(), columnWidths),
    [columnWidths, readVisibleColumnWidths],
  );

  const connectionNames = useMemo(
    () => new Map(connections.map((c) => [c.id, c.name || t("未命名服务")])),
    [connections],
  );
  const categoryMap = useMemo(
    () => new Map<string, Category>(categories.map((c) => [c.id, c])),
    [categories],
  );

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 14,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const lastVisibleId = visible.length > 0 ? visible[visible.length - 1].id : 0;

  // 表头与滚动区滚动条宽度对齐（覆盖经典滚动条与 overlay 两种系统设置）
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setGutter(Math.max(0, el.offsetWidth - el.clientWidth));
      setViewportHeight(el.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // 自动跟随：在底部时，新报文到达 / 筛选变化后滚到最新一条。
  // 满缓冲裁剪后 visible.length 会恒定（如一直是 1000），所以必须依赖最后一条的 id，
  // 才能在新报文顶掉旧报文时仍触发「滚到最新」。
  useLayoutEffect(() => {
    if (!follow || visible.length === 0) return;
    virtualizer.scrollToIndex(visible.length - 1, { align: "end" });
  }, [follow, visible.length, lastVisibleId, filterSignature, viewportHeight, virtualizer]);

  // 选中变化时把该行滚进视野（不影响自动跟随：仅在选中项本身变化时触发）
  const lastSelectedRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (lastSelectedRef.current === selectedMessageId) return;
    lastSelectedRef.current = selectedMessageId;
    if (selectedMessageId == null) return;
    const index = visible.findIndex((m) => m.id === selectedMessageId);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
  }, [selectedMessageId, visible, virtualizer]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= 14;
    if (atBottom) {
      if (!follow) onReachBottom();
    } else if (follow) {
      const maxId = visible.length > 0 ? visible[visible.length - 1].id : 0;
      onLeaveBottom(maxId);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key;
    const store = useApp.getState();

    if (key === "Escape") {
      if (selectedMessageId != null) {
        event.preventDefault();
        store.selectMessage(null);
      }
      return;
    }
    if (
      key !== "ArrowDown" &&
      key !== "ArrowUp" &&
      key !== "Home" &&
      key !== "End" &&
      key !== "PageDown" &&
      key !== "PageUp" &&
      key !== "Enter"
    ) {
      return;
    }
    if (visible.length === 0) return;
    const currentIndex =
      selectedMessageId == null
        ? -1
        : visible.findIndex((m) => m.id === selectedMessageId);

    if (key === "Enter") {
      if (selectedMessageId != null) {
        event.preventDefault();
        store.selectMessage(selectedMessageId, true);
      }
      return;
    }

    event.preventDefault();
    let next = currentIndex;
    switch (key) {
      case "ArrowDown":
        next = currentIndex < 0 ? 0 : Math.min(visible.length - 1, currentIndex + 1);
        break;
      case "ArrowUp":
        next = currentIndex < 0 ? visible.length - 1 : Math.max(0, currentIndex - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = visible.length - 1;
        break;
      case "PageDown":
        next = Math.min(visible.length - 1, Math.max(0, currentIndex) + 10);
        break;
      case "PageUp":
        next = Math.max(0, (currentIndex < 0 ? 0 : currentIndex) - 10);
        break;
      default:
        return;
    }
    if (next < 0 || next >= visible.length) return;
    store.selectMessage(visible[next].id);
  };

  const rows = virtualItems.length > 0 ? virtualItems : [];
  const activeDescendant =
    selectedMessageId != null ? `msg-row-${selectedMessageId}` : undefined;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={gridRef}
        role="grid"
        aria-label={t("报文列表")}
        aria-rowcount={visible.length + 1}
        aria-colcount={visibleColumns.length}
        aria-activedescendant={activeDescendant}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/35"
      >
        <div
          ref={headerRef}
          role="row"
          aria-rowindex={1}
          className="grid h-7 shrink-0 items-center gap-x-1.5 border-b border-border bg-table-head pl-3 text-10 font-medium text-muted-foreground"
          style={{ paddingRight: 12 + gutter, gridTemplateColumns }}
        >
          {visibleColumns.map((column, index) => {
            const nextColumn = visibleColumns[index + 1];
            const leftWidth =
              measuredColumnWidths[column.id] ?? columnWidths?.[column.id];
            const rightWidth = nextColumn
              ? measuredColumnWidths[nextColumn.id] ??
                columnWidths?.[nextColumn.id]
              : undefined;
            return (
              <div
                key={column.id}
                role="columnheader"
                data-column-id={column.id}
                className={cn(
                  "relative flex h-full min-w-0 items-center whitespace-nowrap",
                  (column.id === "qos" || column.id === "retain") &&
                    "justify-center",
                )}
              >
                {t(column.labelKey)}
                {nextColumn && (
                  <ColumnResizeHandle
                    left={column}
                    right={nextColumn}
                    value={leftWidth}
                    rightWidth={rightWidth}
                    captureWidths={captureColumnWidths}
                    onResize={setColumnWidths}
                    onReset={() => setColumnWidths(null)}
                  />
                )}
              </div>
            );
          })}
        </div>

        <div
          ref={scrollRef}
          role="rowgroup"
          aria-label={t("报文行")}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
        >
          <div
            style={{
              height: `${totalSize}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {rows.map((virtualRow) => {
              const message = visible[virtualRow.index];
              if (!message) return null;
              const selected = message.id === selectedMessageId;
              return (
                <MessageRow
                  key={message.id}
                  message={message}
                  index={virtualRow.index}
                  top={virtualRow.start}
                  selected={selected}
                  connectionName={
                    connectionNames.get(message.connectionId) ?? message.connectionId
                  }
                  categoryMap={categoryMap}
                  visibleColumns={visibleColumnIds}
                  gridTemplateColumns={gridTemplateColumns}
                  onSelect={(id) => {
                    gridRef.current?.focus({ preventScroll: true });
                    useApp.getState().selectMessage(id, true);
                  }}
                />
              );
            })}
          </div>
        </div>
      </div>

      {!follow && (
        <button
          type="button"
          onClick={onReturnToLatest}
          className="animate-fade-in absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-full border border-primary-border bg-surface px-2.5 py-1 text-11 font-medium text-primary shadow-[0_8px_24px_-8px_rgba(8,22,18,0.4)] outline-none transition-colors hover:bg-primary-soft focus-visible:ring-2 focus-visible:ring-ring/45"
        >
          <ArrowDown className="size-3.5" />
          {t("回到最新")}
          {unseenCount > 0 && (
            <span className="rounded-full bg-primary px-1.5 py-px text-10 font-semibold tabular-nums text-primary-foreground">
              {t("{count} 条新报文", { count: formatNumber(unseenCount) })}
            </span>
          )}
        </button>
      )}
    </div>
  );
}

type ColumnResizeHandleProps = {
  left: MessageColumnDefinition;
  right: MessageColumnDefinition;
  value?: number;
  rightWidth?: number;
  captureWidths: () => MessageColumnWidths;
  onResize: (widths: MessageColumnWidths) => void;
  onReset: () => void;
};

/**
 * 表头列边界手柄。拖动左右两列等量增减，总宽不变；双击恢复默认列宽。
 * 快捷键与三栏分隔条一致：←/→ 8px，Shift 加速，Home/End 到限位。
 */
function ColumnResizeHandle({
  left,
  right,
  value,
  rightWidth,
  captureWidths,
  onResize,
  onReset,
}: ColumnResizeHandleProps) {
  const t = useT();
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidths: MessageColumnWidths;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(
    () => () => {
      document.body.classList.remove("is-resizing-columns");
    },
    [],
  );

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    document.body.classList.remove("is-resizing-columns");
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const applyDelta = (startWidths: MessageColumnWidths, delta: number) => {
    const next = resizeAdjacentColumnWidths(
      startWidths,
      left.id,
      right.id,
      delta,
    );
    if (next !== startWidths) onResize(next);
  };

  const leftMin = MESSAGE_COLUMN_MIN_WIDTHS[left.id];
  const rightMin = MESSAGE_COLUMN_MIN_WIDTHS[right.id];
  const maxValue =
    value != null && rightWidth != null
      ? Math.round(value + rightWidth - Math.min(rightMin, rightWidth))
      : undefined;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("调整「{left}」与「{right}」列宽", {
        left: t(left.labelKey),
        right: t(right.labelKey),
      })}
      aria-valuemin={Math.round(Math.min(leftMin, value ?? leftMin))}
      aria-valuemax={maxValue}
      aria-valuenow={value == null ? undefined : Math.round(value)}
      aria-valuetext={
        value == null ? undefined : t("{width} 像素", { width: Math.round(value) })
      }
      data-column-resizer={left.id}
      tabIndex={0}
      title={t("{left} / {right} 列宽：拖动调整，双击恢复默认，方向键微调", {
        left: t(left.labelKey),
        right: t(right.labelKey),
      })}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const startWidths = captureWidths();
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidths,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.focus({ preventScroll: true });
        setDragging(true);
        document.body.classList.add("is-resizing-columns");
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        applyDelta(drag.startWidths, event.clientX - drag.startX);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={() => {
        dragRef.current = null;
        setDragging(false);
        document.body.classList.remove("is-resizing-columns");
      }}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const step = event.shiftKey
          ? COLUMN_WIDTH_KEYBOARD_STEP * 4
          : COLUMN_WIDTH_KEYBOARD_STEP;
        let delta: number | null = null;
        if (event.key === "ArrowLeft") delta = -step;
        else if (event.key === "ArrowRight") delta = step;
        else if (event.key === "Home") delta = -1_000_000;
        else if (event.key === "End") delta = 1_000_000;
        if (delta === null) return;
        event.preventDefault();
        applyDelta(captureWidths(), delta);
      }}
      className="group absolute -right-2 inset-y-0 z-20 w-2.5 cursor-col-resize touch-none select-none outline-none"
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-y-[5px] left-1/2 w-px -translate-x-1/2 rounded-full transition-colors",
          dragging
            ? "bg-primary"
            : "bg-border-strong/60 group-hover:bg-primary/70 group-focus-visible:bg-primary",
        )}
      />
    </div>
  );
}

function CatChip({ category }: { category: Category }) {
  return (
    <span
      className="inline-flex h-[17px] min-w-0 max-w-full shrink-0 items-center gap-1 rounded-[4px] border px-1 text-10 leading-none text-foreground/90"
      style={{
        backgroundColor: withAlpha(category.color, "1c"),
        borderColor: withAlpha(category.color, "3d"),
      }}
    >
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: category.color }}
      />
      <span className="truncate">{category.name}</span>
    </span>
  );
}

function MessageRow({
  message,
  index,
  top,
  selected,
  connectionName,
  categoryMap,
  visibleColumns,
  gridTemplateColumns,
  onSelect,
}: {
  message: MessageDto;
  index: number;
  top: number;
  selected: boolean;
  connectionName: string;
  categoryMap: Map<string, Category>;
  visibleColumns: ReadonlySet<MessageColumnId>;
  gridTemplateColumns: string;
  onSelect: (id: number) => void;
}) {
  const t = useT();
  const summary = getMessageSummary(message);
  const cats = message.categoryIds
    .map((id) => categoryMap.get(id))
    .filter((c): c is Category => Boolean(c));
  const hasError = message.processingStatus === "error";
  const categoryTitle =
    cats.length > 0
      ? t("分类：{names}", { names: cats.map((c) => c.name).join(", ") })
      : t("未分类");
  const payloadTitle = hasError
    ? t("处理失败：{error}\n{summary}", {
        error: message.processingError ?? t("未知错误"),
        summary,
      })
    : summary;

  return (
    <div
      id={`msg-row-${message.id}`}
      role="row"
      aria-rowindex={index + 2}
      aria-selected={selected}
      data-message-id={message.id}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(message.id)}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: ROW_HEIGHT,
        transform: `translateY(${top}px)`,
        gridTemplateColumns,
      }}
      className={cn(
        "grid cursor-default select-none items-center gap-x-1.5 border-b border-border/45 px-3 text-11-5 outline-none transition-colors",
        selected
          ? "bg-row-selected shadow-[inset_2px_0_0_var(--primary)]"
          : "hover:bg-row-hover",
      )}
    >
      {visibleColumns.has("time") && (
        <div
          role="gridcell"
          className="truncate font-mono text-10-5 tabular-nums text-muted-foreground"
          title={formatDateTime(message.receivedAt)}
        >
          {formatClock(message.receivedAt)}
        </div>
      )}
      {visibleColumns.has("service") && (
        <div
          role="gridcell"
          className="truncate text-11 text-muted-foreground"
          title={connectionName}
        >
          {connectionName}
        </div>
      )}
      <div
        role="gridcell"
        className="truncate font-mono text-11 font-medium text-foreground/90"
        title={message.topic}
      >
        {message.topic || t("(空 topic)")}
      </div>
      {visibleColumns.has("category") && (
        <div role="gridcell" className="flex min-w-0 items-center gap-1 overflow-hidden" title={categoryTitle}>
          {cats.length === 0 ? (
            <span className="truncate text-10 text-faint">{t("未分类")}</span>
          ) : (
            <>
              <CatChip category={cats[0]} />
              {cats.length > 1 && (
                <span className="shrink-0 text-10 tabular-nums text-muted-foreground">
                  +{cats.length - 1}
                </span>
              )}
            </>
          )}
        </div>
      )}
      {visibleColumns.has("qos") && (
        <div
          role="gridcell"
          className="text-center font-mono text-10-5 tabular-nums text-muted-foreground"
        >
          {message.qos}
        </div>
      )}
      {visibleColumns.has("retain") && (
        <div
          role="gridcell"
          className="text-center text-10-5"
          title={
            message.retain
              ? t("retain = true（保留消息）")
              : t("retain = false")
          }
        >
          {message.retain ? (
            <span className="font-semibold text-primary">{t("是")}</span>
          ) : (
            <span className="text-faint">—</span>
          )}
        </div>
      )}
      {visibleColumns.has("payload") && (
        <div role="gridcell" className="flex min-w-0 items-center gap-1.5" title={payloadTitle}>
          {hasError && (
            <AlertTriangle
              className="size-3 shrink-0 text-destructive"
              aria-label={t("处理失败")}
            />
          )}
          <span
            className={cn(
              "truncate font-mono text-10-5",
              hasError ? "text-foreground/75" : "text-muted-foreground",
            )}
          >
            {summary}
          </span>
        </div>
      )}
    </div>
  );
}
