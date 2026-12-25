import { Check, Plus, Tags } from "lucide-react";
import { useApp } from "@/lib/store";
import { withAlpha } from "@/lib/category-colors";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";

/**
 * 分类筛选条：全部 / 未分类 / 多选自定义分类（并集）。
 * 与连接、topic、关键字之间是 AND；按分类筛选不会改动 MQTT 订阅。
 */
export function CategoryStrip() {
  const t = useT();
  const categories = useApp((s) => s.categories);
  const categoryMode = useApp((s) => s.categoryMode);
  const categoryIds = useApp((s) => s.categoryIds);

  const isAll = categoryMode === "all";
  const isUncategorized = categoryMode === "uncategorized";

  const chipBase =
    "inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full border px-2 text-11 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45";

  return (
    <div
      role="group"
      aria-label={t("分类筛选")}
      className="no-scrollbar flex shrink-0 items-center gap-1 overflow-x-auto px-4 pb-2.5"
    >
      <span className="mr-1 flex shrink-0 items-center gap-1 text-10 font-semibold uppercase tracking-[0.06em] text-faint">
        <Tags className="size-3" />
        {t("分类")}
      </span>

      <button
        type="button"
        aria-pressed={isAll}
        title={t("显示全部分类的报文")}
        onClick={() => useApp.getState().setCategoryMode("all")}
        className={cn(
          chipBase,
          isAll
            ? "border-primary-border bg-primary-soft font-medium text-primary"
            : "border-border bg-surface-2 text-muted-foreground hover:border-border-strong hover:text-foreground",
        )}
      >
        {t("全部")}
      </button>

      <button
        type="button"
        aria-pressed={isUncategorized}
        title={t("只显示没有命中任何自定义分类的报文")}
        onClick={() =>
          useApp.getState().setCategoryMode(isUncategorized ? "all" : "uncategorized")
        }
        className={cn(
          chipBase,
          isUncategorized
            ? "border-primary-border bg-primary-soft font-medium text-primary"
            : "border-border bg-surface-2 text-muted-foreground hover:border-border-strong hover:text-foreground",
        )}
      >
        {t("未分类")}
      </button>

      {categories.length > 0 && (
        <span className="mx-0.5 h-3.5 w-px shrink-0 bg-border" aria-hidden="true" />
      )}

      {categories.map((cat) => {
        const active = categoryMode === "custom" && categoryIds.includes(cat.id);
        return (
          <button
            key={cat.id}
            type="button"
            aria-pressed={active}
            title={t("{name} · 规则：{rules}", {
              name: cat.name,
              rules: cat.filters.join(t("、")) || t("未设置"),
            })}
            onClick={() => useApp.getState().toggleCategory(cat.id)}
            style={
              active
                ? {
                    backgroundColor: withAlpha(cat.color, "1f"),
                    borderColor: withAlpha(cat.color, "66"),
                  }
                : undefined
            }
            className={cn(
              chipBase,
              active
                ? "font-medium text-foreground"
                : "border-border bg-surface-2 text-muted-foreground hover:border-border-strong hover:text-foreground",
            )}
          >
            {active ? (
              <Check className="size-2.5" style={{ color: cat.color }} strokeWidth={3} />
            ) : (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: cat.color }}
              />
            )}
            {cat.name}
          </button>
        );
      })}

      {categories.length === 0 && (
        <span className="shrink-0 px-1 text-10-5 text-faint">
          {t("还没有分类")}
        </span>
      )}

      <button
        type="button"
        onClick={() => useApp.getState().openCategoriesDialog({ createNew: true })}
        className="inline-flex h-[22px] shrink-0 items-center gap-0.5 rounded-full border border-dashed border-border-strong px-2 text-10-5 text-muted-foreground outline-none transition-colors hover:border-primary/50 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/45"
      >
        <Plus className="size-2.5" />
        {t("新建分类")}
      </button>
    </div>
  );
}
