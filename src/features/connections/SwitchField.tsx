import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

/**
 * 表单开关行：左侧文案（如「已启用 / 未启用」「连接时清除会话」）+ 右侧 Switch。
 * TLS / Clean Session / 自动重连原先各自复制同一段结构，统一到这里。
 */
export function SwitchField({
  id,
  label,
  checked,
  onCheckedChange,
  disabled = false,
  ariaLabel,
  title,
}: {
  id: string;
  label: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
}) {
  return (
    <div
      className={cn(
        "mt-1.5 flex h-8 items-center justify-between gap-2 rounded-md border border-input bg-[var(--input-bg)] px-2.5",
        disabled && "opacity-60",
      )}
    >
      <span className="truncate text-[11px] text-foreground">{label}</span>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={ariaLabel}
        title={title}
      />
    </div>
  );
}
