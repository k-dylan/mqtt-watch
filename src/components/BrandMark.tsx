import appIcon from "../../assets/app-icon.svg";
import { cn } from "@/lib/utils";

export function BrandMark({ className }: { className?: string }) {
  return (
    <img
      src={appIcon}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn(
        "drag-none shrink-0 rounded-[7px] shadow-[0_1px_2px_rgba(8,20,16,0.25)]",
        className,
      )}
    />
  );
}
