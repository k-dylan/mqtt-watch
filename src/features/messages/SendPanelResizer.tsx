import { useEffect, useRef, useState } from "react";
import { KEYBOARD_RESIZE_STEP } from "@/lib/pane-layout";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type SendPanelResizerProps = {
  height: number;
  min: number;
  max: number;
  /** 传入的是期望高度；调用方负责按当前可用空间 clamp。 */
  onChange: (height: number) => void;
  onReset: () => void;
};

/**
 * 发送区顶部的高度拖动手柄（与三栏分隔条同一套交互约定）：
 * 指针上下拖动；↑/↓ 微调（Shift 加速）；Home/End 到限位；双击恢复默认。
 */
export function SendPanelResizer({
  height,
  min,
  max,
  onChange,
  onReset,
}: SendPanelResizerProps) {
  const t = useT();
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startHeight: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(
    () => () => {
      document.body.classList.remove("is-resizing-send-panel");
    },
    [],
  );

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    document.body.classList.remove("is-resizing-send-panel");
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("调整发送区高度")}
      aria-controls="send-panel"
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(height)}
      aria-valuetext={t("{width} 像素", { width: Math.round(height) })}
      tabIndex={0}
      title={t("拖动调整发送区高度，双击恢复默认，方向键微调")}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragRef.current = {
          pointerId: event.pointerId,
          startY: event.clientY,
          startHeight: height,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.focus({ preventScroll: true });
        setDragging(true);
        document.body.classList.add("is-resizing-send-panel");
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        // The panel is anchored to the bottom: dragging the top edge upward
        // (smaller clientY) makes it taller.
        onChange(drag.startHeight + drag.startY - event.clientY);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={() => {
        dragRef.current = null;
        setDragging(false);
        document.body.classList.remove("is-resizing-send-panel");
      }}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const step = event.shiftKey ? KEYBOARD_RESIZE_STEP * 4 : KEYBOARD_RESIZE_STEP;
        let next: number | null = null;
        if (event.key === "ArrowUp") next = height + step;
        else if (event.key === "ArrowDown") next = height - step;
        else if (event.key === "Home") next = min;
        else if (event.key === "End") next = max;
        if (next === null) return;
        event.preventDefault();
        onChange(next);
      }}
      className={cn(
        // Overlay the top edge instead of taking layout height: the title row
        // must sit directly under the line, just like the three-column splitters.
        "group absolute inset-x-0 top-0 z-20 flex h-2.5 cursor-row-resize touch-none select-none outline-none",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 h-px transition-colors",
          dragging
            ? "bg-primary"
            : "bg-border group-hover:bg-primary/65 group-focus-visible:bg-primary",
        )}
      />
    </div>
  );
}
