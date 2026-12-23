import type { ReactNode } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type EmptyAction = {
  label: string;
  onClick: () => void;
  variant?: ButtonProps["variant"];
  icon?: ReactNode;
  disabled?: boolean;
  title?: string;
};

export type EmptySpec = {
  icon: ReactNode;
  title: string;
  description: ReactNode;
  actions?: EmptyAction[];
  extra?: ReactNode;
  tone?: "default" | "danger" | "warn";
};

export function MessageEmptyState({
  icon,
  title,
  description,
  actions,
  extra,
  tone = "default",
}: EmptySpec) {
  return (
    <div className="animate-fade-in flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-10 text-center">
      <div
        className={cn(
          "flex size-11 items-center justify-center rounded-xl border",
          tone === "danger" && "border-destructive-border bg-destructive-soft text-destructive",
          tone === "warn" && "border-warn-border bg-warn-soft text-warn",
          tone === "default" && "border-border bg-surface-2 text-muted-foreground",
        )}
      >
        {icon}
      </div>
      <h2 className="mt-3.5 text-[13.5px] font-semibold tracking-tight text-foreground">
        {title}
      </h2>
      <div className="mt-1.5 max-w-[440px] whitespace-pre-line text-[11.5px] leading-relaxed text-muted-foreground">
        {description}
      </div>
      {extra}
      {actions && actions.length > 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {actions.map((action) => (
            <Button
              key={action.label}
              size="sm"
              variant={action.variant ?? "outline"}
              onClick={action.onClick}
              disabled={action.disabled}
              title={action.title}
            >
              {action.icon}
              {action.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
