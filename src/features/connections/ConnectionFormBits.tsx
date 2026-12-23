import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

export function RequiredMark() {
  return (
    <span className="text-destructive" aria-hidden="true">
      {" "}
      *
    </span>
  );
}

export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p
      id={id}
      role="alert"
      className="mt-1 flex items-start gap-1 text-[10.5px] leading-relaxed text-destructive"
    >
      <AlertTriangle className="mt-[1px] size-3 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </p>
  );
}

export function SectionTitle({
  icon,
  title,
  hint,
  id,
}: {
  icon: ReactNode;
  title: string;
  hint?: ReactNode;
  id?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      <h3 id={id} className="shrink-0 text-[12px] font-semibold text-foreground">
        {title}
      </h3>
      {hint && (
        <span className="ml-auto min-w-0 truncate pl-2 font-mono text-[10px] text-faint">
          {hint}
        </span>
      )}
    </div>
  );
}
