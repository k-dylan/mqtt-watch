import { cn } from "@/lib/utils";
import { effectiveStatus, STATUS_DOT_CLASS, STATUS_DOT_RING } from "@/lib/format";
import type { ConnectionRuntime } from "@/lib/types";

export function StatusDot({
  runtime,
  size = "md",
  className,
}: {
  runtime?: ConnectionRuntime;
  size?: "sm" | "md";
  className?: string;
}) {
  const eff = effectiveStatus(runtime);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block shrink-0 rounded-full",
        size === "sm" ? "size-1.5" : "size-2",
        STATUS_DOT_CLASS[eff],
        STATUS_DOT_RING[eff],
        className,
      )}
    />
  );
}
