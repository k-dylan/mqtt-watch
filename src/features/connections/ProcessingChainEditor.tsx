import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn, generateId } from "@/lib/utils";
import type { ProcessorKind, ProcessorStep } from "@/lib/types";
import { PROCESSOR_OPTIONS, processorLabel } from "@/lib/processor-options";
import { useT } from "@/lib/i18n";

/**
 * 处理链编辑：gzip / base64 / hex 的添加、上移、下移、删除。
 * 顺序即执行顺序；步骤 id 由前端生成，保存时原样提交。
 */
export function ProcessingChainEditor({
  steps,
  onChange,
  disabled = false,
}: {
  steps: ProcessorStep[];
  onChange: (steps: ProcessorStep[]) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const add = (kind: ProcessorKind) => {
    onChange([...steps, { id: generateId("step"), kind }]);
  };

  const remove = (index: number) => {
    onChange(steps.filter((_, i) => i !== index));
  };

  const move = (index: number, delta: -1 | 1) => {
    const next = index + delta;
    if (next < 0 || next >= steps.length) return;
    const copy = steps.slice();
    const current = copy[index];
    copy[index] = copy[next];
    copy[next] = current;
    onChange(copy);
  };

  const iconBtn =
    "inline-flex size-6 items-center justify-center rounded-[5px] text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-35";

  return (
    <div>
      {steps.length === 0 ? (
        <div className="rounded-md border border-dashed border-border-strong bg-surface-2 px-3 py-2.5 text-11 leading-relaxed text-muted-foreground">
          {t("未配置处理链：直接使用原始 payload 作为可读文本、搜索与默认来源。")}
        </div>
      ) : (
        <ol className="space-y-1.5" aria-label={t("处理步骤（按执行顺序）")}>
          {steps.map((step, index) => {
            const meta = PROCESSOR_OPTIONS.find((option) => option.kind === step.kind);
            return (
              <li
                key={step.id}
                className="flex items-center gap-2 rounded-md border border-border bg-surface px-2 py-1.5"
              >
                <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary-soft text-10 font-semibold tabular-nums text-primary">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-11-5 font-medium leading-tight text-foreground">
                    {processorLabel(step.kind)}
                  </span>
                  <span className="mt-0.5 block truncate text-10 leading-tight text-faint">
                    {meta ? t(meta.descriptionKey) : null}
                  </span>
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={t("上移第 {index} 步", { index: index + 1 })}
                    title={t("上移")}
                    disabled={disabled || index === 0}
                    onClick={() => move(index, -1)}
                    className={iconBtn}
                  >
                    <ArrowUp className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("下移第 {index} 步", { index: index + 1 })}
                    title={t("下移")}
                    disabled={disabled || index === steps.length - 1}
                    onClick={() => move(index, 1)}
                    className={iconBtn}
                  >
                    <ArrowDown className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("删除第 {index} 步（{kind}）", {
                      index: index + 1,
                      kind: processorLabel(step.kind),
                    })}
                    title={t("删除步骤")}
                    disabled={disabled}
                    onClick={() => remove(index)}
                    className={cn(iconBtn, "hover:bg-destructive-soft hover:text-destructive")}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="text-10 text-faint">{t("添加步骤")}</span>
        {PROCESSOR_OPTIONS.map((option) => (
          <Button
            key={option.kind}
            type="button"
            size="xs"
            variant="outline"
            disabled={disabled}
            title={t(option.descriptionKey)}
            onClick={() => add(option.kind)}
          >
            <Plus className="size-3" />
            {t(option.labelKey)}
          </Button>
        ))}
      </div>

      <p className="mt-2 text-10 leading-relaxed text-faint">
        {t(
          "按从上到下的顺序执行，上一步的输出作为下一步的输入。任一步失败，该条报文标记为处理失败并回退原始 payload；原始字节始终保留。保存后缓冲内已有报文会按新链重新计算。",
        )}
      </p>
    </div>
  );
}
