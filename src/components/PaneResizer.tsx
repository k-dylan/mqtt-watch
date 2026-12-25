import { useEffect, useRef, useState } from "react";
import { KEYBOARD_RESIZE_STEP } from "@/lib/pane-layout";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type PaneResizerProps = {
  /** 分隔线在 main 内的 x 坐标（px）。 */
  left: number;
  /** 左侧栏当前宽度（也是 aria-valuenow）。 */
  width: number;
  min: number;
  max: number;
  label: string;
  controls?: string;
  onResize: (nextWidth: number) => void;
  onReset: () => void;
};

/**
 * 三栏分隔条：指针拖动调宽；方向键微调（Shift 加速）；Home/End 到限位；
 * 双击恢复默认布局。命中区域比 1px 边线宽，视觉上仍是一条细线。
 */
export function PaneResizer({
  left,
  width,
  min,
  max,
  label,
  controls,
  onResize,
  onReset,
}: PaneResizerProps) {
  const t = useT();
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(
    () => () => {
      document.body.classList.remove("is-resizing-panes");
    },
    [],
  );

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    document.body.classList.remove("is-resizing-panes");
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(width)}
      aria-valuetext={t("{width} 像素", { width: Math.round(width) })}
      tabIndex={0}
      title={t("{label}：拖动调整，双击恢复默认，方向键微调", { label })}
      style={{ left }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth: width,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.focus({ preventScroll: true });
        setDragging(true);
        document.body.classList.add("is-resizing-panes");
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        onResize(drag.startWidth + event.clientX - drag.startX);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={() => {
        dragRef.current = null;
        setDragging(false);
        document.body.classList.remove("is-resizing-panes");
      }}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const step = event.shiftKey ? KEYBOARD_RESIZE_STEP * 4 : KEYBOARD_RESIZE_STEP;
        let next: number | null = null;
        if (event.key === "ArrowLeft") next = width - step;
        else if (event.key === "ArrowRight") next = width + step;
        else if (event.key === "Home") next = min;
        else if (event.key === "End") next = max;
        if (next === null) return;
        event.preventDefault();
        onResize(next);
      }}
      className="group absolute inset-y-0 z-30 w-2.5 -translate-x-1/2 cursor-col-resize touch-none select-none outline-none"
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors",
          dragging
            ? "bg-primary"
            : "bg-transparent group-hover:bg-primary/65 group-focus-visible:bg-primary",
        )}
      />
    </div>
  );
}
