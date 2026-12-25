import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Loader2,
  Plus,
  Trash2,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Hint } from "@/components/simple-tooltip";
import { useApp } from "@/lib/store";
import { CATEGORY_COLORS } from "@/lib/category-colors";
import { handleRadioGroupKeyDown } from "@/lib/a11y";
import { cn, generateId } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import {
  categoryRuleValues,
  draftFromCategory,
  serializeDraft,
  validateCategoryDraft,
  type CategoryDraft,
} from "./category-draft";

export function CategoryManagerDialog({ createNew = false }: { createNew?: boolean }) {
  const t = useT();
  const categories = useApp((s) => s.categories);

  const initialTarget: string | "new" =
    createNew || categories.length === 0 ? "new" : categories[0].id;
  const [selectedId, setSelectedId] = useState<string | "new">(initialTarget);
  const [draft, setDraft] = useState<CategoryDraft>(() =>
    draftFromCategory(
      initialTarget === "new"
        ? null
        : categories.find((c) => c.id === initialTarget) ?? null,
    ),
  );
  const [baseline, setBaseline] = useState(() => serializeDraft(draft));
  const [attempted, setAttempted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<string | "new" | null>(null);

  const dirty = serializeDraft(draft) !== baseline;

  /* ---------- 校验 ---------- */

  const validation = useMemo(() => validateCategoryDraft(draft), [draft]);
  // 名称 / 「至少一条规则」仅在尝试保存后展示；逐行错误（仅非空行）即时反馈。
  const nameError = attempted ? validation.name : null;
  const noRulesError = attempted ? validation.rules : null;
  const filterErrors = validation.ruleErrors;

  /* ---------- 切换 / 关闭 ---------- */

  const loadTarget = (target: string | "new") => {
    const cat =
      target === "new" ? null : useApp.getState().categories.find((c) => c.id === target) ?? null;
    const nextDraft = draftFromCategory(cat);
    setSelectedId(target);
    setDraft(nextDraft);
    setBaseline(serializeDraft(nextDraft));
    setAttempted(false);
    setSubmitError(null);
    setPendingSwitch(null);
  };

  const requestSelect = (target: string | "new") => {
    if (target === selectedId) {
      setPendingSwitch(null);
      return;
    }
    if (dirty) setPendingSwitch(target);
    else loadTarget(target);
  };

  const requestClose = () => {
    if (dirty) {
      useApp.getState().openConfirm({
        title: t("放弃未保存的分类修改？"),
        description: t("当前分类有尚未保存的修改，关闭分类管理后将丢失。"),
        confirmLabel: t("放弃修改并关闭"),
        destructive: true,
        onConfirm: () => {
          useApp.getState().closeDialog();
        },
      });
      return;
    }
    useApp.getState().closeDialog();
  };

  /* ---------- 草稿编辑 ---------- */

  const updateFilter = (key: string, value: string) => {
    setDraft((prev) => ({
      ...prev,
      filters: prev.filters.map((row) => (row.key === key ? { ...row, value } : row)),
    }));
    if (submitError) setSubmitError(null);
  };

  const addFilter = () => {
    setDraft((prev) => ({
      ...prev,
      filters: [...prev.filters, { key: generateId("rule"), value: "" }],
    }));
  };

  const removeFilter = (key: string) => {
    setDraft((prev) => ({
      ...prev,
      filters: prev.filters.filter((row) => row.key !== key),
    }));
  };

  /* ---------- 保存 / 删除 ---------- */

  const handleSave = async () => {
    if (submitting) return;
    setAttempted(true);
    setSubmitError(null);

    // 与渲染共用同一份纯函数校验；空行忽略、仅无任何非空规则时给出「至少一条」。
    const validation = validateCategoryDraft(draft);
    if (!validation.valid) {
      setSubmitError(t("请先修正标红的字段，再保存分类。"));
      return;
    }
    const name = draft.name.trim();
    const filters = categoryRuleValues(draft);

    setSubmitting(true);
    const result = await useApp.getState().saveCategory({
      id: selectedId === "new" ? null : selectedId,
      name,
      color: draft.color,
      filters,
    });
    setSubmitting(false);

    if (result.ok && result.category) {
      const saved = result.category;
      const nextDraft = draftFromCategory(saved);
      setSelectedId(saved.id);
      setDraft(nextDraft);
      setBaseline(serializeDraft(nextDraft));
      setAttempted(false);
      setSubmitError(null);
    } else {
      setSubmitError(result.error ?? t("保存分类失败，请重试。"));
    }
  };

  const handleDelete = () => {
    if (selectedId === "new") return;
    const cat = categories.find((c) => c.id === selectedId);
    if (!cat) return;
    useApp.getState().openConfirm({
      title: t("删除分类「{name}」？", { name: cat.name }),
      description:
        t(
          "删除后，当前缓冲内的报文会立即按剩余规则重新归类；不会删除任何报文、订阅或连接。此操作不可撤销。",
        ) + (dirty ? t("\n当前未保存的修改也会一并丢弃。") : ""),
      confirmLabel: t("删除分类"),
      destructive: true,
      onConfirm: async () => {
        const result = await useApp.getState().deleteCategory(cat.id);
        if (!result.ok) return;
        const remaining = useApp.getState().categories;
        const next = remaining[0] ?? null;
        const nextDraft = draftFromCategory(next);
        setSelectedId(next ? next.id : "new");
        setDraft(nextDraft);
        setBaseline(serializeDraft(nextDraft));
        setAttempted(false);
        setSubmitError(null);
        setPendingSwitch(null);
      },
    });
  };

  const inputClass = "mt-1.5 font-mono text-11-5";
  const fieldErrorClass =
    "mt-1 flex items-start gap-1 text-10-5 leading-relaxed text-destructive";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogContent
        className="max-w-[min(880px,calc(100vw-48px))]"
        hideClose={submitting}
      >
        <DialogHeader>
          <DialogTitle>{t("分类管理")}</DialogTitle>
          <DialogDescription>
            {t(
              "分类全局共用，按 MQTT topic 规则自动归类报文。新增、修改或删除分类只影响查看与筛选，不会改动 MQTT 订阅，也不会删除报文。",
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col sm:h-[min(540px,60vh)] sm:flex-row">
          {/* 左：分类列表 */}
          <div className="flex w-full shrink-0 flex-col border-b border-border sm:w-[236px] sm:border-b-0 sm:border-r">
            <div className="flex items-center justify-between px-3 pb-2 pt-3">
              <span className="text-10-5 font-semibold uppercase tracking-[0.06em] text-muted-foreground">
                {t("全部分类")}{" "}
                <span className="tabular-nums text-faint">{categories.length}</span>
              </span>
              <Button size="xs" variant="outline" onClick={() => requestSelect("new")}>
                <Plus className="size-3" />
                {t("新建")}
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              {categories.length === 0 && selectedId !== "new" ? (
                <div className="rounded-md border border-dashed border-border-strong px-3 py-6 text-center text-10-5 leading-relaxed text-muted-foreground">
                  {t("还没有分类。")}
                  <br />
                  {t("新建一个分类，按 topic 自动归类报文。")}
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {categories.map((cat) => {
                    const active = selectedId === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        aria-current={active ? "true" : undefined}
                        onClick={() => requestSelect(cat.id)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45",
                          active ? "bg-nav-active" : "hover:bg-nav-hover",
                        )}
                      >
                        <span
                          aria-hidden="true"
                          className="size-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: cat.color }}
                        />
                        <span className="min-w-0 flex-1">
                          <span
                            className={cn(
                              "block truncate text-12",
                              active ? "font-medium text-foreground" : "text-foreground/90",
                            )}
                          >
                            {cat.name}
                          </span>
                          <span className="mt-0.5 block truncate text-10 text-faint">
                            {t("{count} 条规则 · {filter}", {
                              count: cat.filters.length,
                              filter: cat.filters[0] ?? "—",
                            })}
                          </span>
                        </span>
                        {active && (
                          <ChevronRight className="size-3 shrink-0 text-muted-foreground" />
                        )}
                      </button>
                    );
                  })}
                  {selectedId === "new" && (
                    <div className="flex items-center gap-2 rounded-md bg-nav-active px-2 py-1.5">
                      <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-dashed border-primary text-primary">
                        <Plus className="size-2.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-12 font-medium text-foreground">
                          {t("新建分类")}
                        </span>
                        <span className="mt-0.5 block text-10 text-faint">
                          {t("尚未保存")}
                        </span>
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 右：编辑表单 */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
              {pendingSwitch !== null ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 py-8 text-center">
                  <span className="flex size-9 items-center justify-center rounded-full border border-warn-border bg-warn-soft text-warn">
                    <AlertTriangle className="size-4" />
                  </span>
                  <p className="text-12 font-medium text-foreground">
                    {t("当前分类有未保存的修改")}
                  </p>
                  <p className="max-w-[280px] text-11 leading-relaxed text-muted-foreground">
                    {t("切换后会丢失这些修改。可以继续编辑后保存，或放弃修改并切换。")}
                  </p>
                  <div className="mt-1.5 flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setPendingSwitch(null)}
                    >
                      {t("继续编辑")}
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => loadTarget(pendingSwitch)}
                    >
                      {t("放弃修改并切换")}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-12-5 font-semibold text-foreground">
                      {selectedId === "new" ? t("新建分类") : t("编辑分类")}
                    </h3>
                    {dirty && (
                      <span className="inline-flex items-center gap-1.5 text-10-5 text-warn">
                        <span className="size-1.5 rounded-full bg-warn" aria-hidden="true" />
                        {t("有未保存的修改")}
                      </span>
                    )}
                  </div>

                  <div className="mt-3 space-y-3.5">
                    {/* 名称 */}
                    <div>
                      <Label htmlFor="category-name" className="text-11-5">
                        {t("名称")}
                      </Label>
                      <Input
                        id="category-name"
                        value={draft.name}
                        onChange={(event) => {
                          setDraft((prev) => ({ ...prev, name: event.target.value }));
                          if (submitError) setSubmitError(null);
                        }}
                        placeholder={t("例如 告警 / 状态 / 设备心跳")}
                        maxLength={40}
                        autoComplete="off"
                        spellCheck={false}
                        aria-invalid={nameError ? true : undefined}
                        aria-describedby={nameError ? "category-name-error" : undefined}
                        className="mt-1.5"
                      />
                      {nameError && (
                        <p id="category-name-error" role="alert" className={fieldErrorClass}>
                          <AlertTriangle className="mt-[1px] size-3 shrink-0" />
                          {nameError}
                        </p>
                      )}
                    </div>

                    {/* 颜色色板 */}
                    <div>
                      <span className="text-11-5 font-medium leading-none text-foreground">
                        {t("颜色")}
                      </span>
                      <div
                        role="radiogroup"
                        aria-label={t("分类颜色")}
                        onKeyDown={handleRadioGroupKeyDown}
                        className="mt-2 flex flex-wrap items-center gap-2"
                      >
                        {CATEGORY_COLORS.map((color) => {
                          const active =
                            draft.color.toLowerCase() === color.value.toLowerCase();
                          return (
                            <button
                              key={color.value}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              aria-label={`${t(color.labelKey)} ${color.value}`}
                              title={`${t(color.labelKey)} ${color.value}`}
                              onClick={() =>
                                setDraft((prev) => ({ ...prev, color: color.value }))
                              }
                              className="flex size-6 items-center justify-center rounded-full outline-none transition-transform focus-visible:ring-2 focus-visible:ring-ring/45"
                              style={{
                                backgroundColor: color.value,
                                boxShadow: active
                                  ? `0 0 0 2px var(--surface), 0 0 0 4px ${color.value}`
                                  : undefined,
                              }}
                            >
                              {active && (
                                <Check
                                  className="size-3 text-white drop-shadow-[0_1px_1px_rgba(0,0,0,0.35)]"
                                  strokeWidth={3}
                                />
                              )}
                            </button>
                          );
                        })}
                      </div>
                      <p className="mt-2 text-10 leading-relaxed text-faint">
                        {t("颜色用于分类筛选条、分类列与详情标记；色值为 #RRGGBB。")}
                      </p>
                    </div>

                    {/* 匹配规则 */}
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-11-5 font-medium leading-none text-foreground">
                          {t("匹配规则（topic filter）")}
                        </span>
                        <span className="text-10 text-faint">{t("任一规则命中即归入")}</span>
                      </div>

                      <div className="mt-2 space-y-1.5">
                        {draft.filters.map((row, index) => {
                          const err = filterErrors[row.key] ?? null;
                          return (
                            <div key={row.key}>
                              <div className="flex items-center gap-1.5">
                                <Input
                                  id={`category-rule-${row.key}`}
                                  value={row.value}
                                  onChange={(event) =>
                                    updateFilter(row.key, event.target.value)
                                  }
                                  placeholder={
                                    index === 0
                                      ? t("例如 factory/+/alarm 或 devices/#")
                                      : t("再添加一条匹配规则")
                                  }
                                  aria-label={t("匹配规则 {index}", { index: index + 1 })}
                                  aria-invalid={err ? true : undefined}
                                  aria-describedby={
                                    err ? `category-rule-${row.key}-error` : undefined
                                  }
                                  spellCheck={false}
                                  autoComplete="off"
                                  className={cn(inputClass, "h-8")}
                                />
                                <Hint label={t("删除该规则")}>
                                  <button
                                    type="button"
                                    aria-label={t("删除匹配规则 {index}", {
                                      index: index + 1,
                                    })}
                                    onClick={() => removeFilter(row.key)}
                                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-destructive-soft hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/45"
                                  >
                                    <Trash2 className="size-3.5" />
                                  </button>
                                </Hint>
                              </div>
                              {err && (
                                <p
                                  id={`category-rule-${row.key}-error`}
                                  role="alert"
                                  className={fieldErrorClass}
                                >
                                  <AlertTriangle className="mt-[1px] size-3 shrink-0" />
                                  {err}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {noRulesError && (
                        <p
                          id="category-rules-error"
                          role="alert"
                          className={cn(fieldErrorClass, "mt-2")}
                        >
                          <AlertTriangle className="mt-[1px] size-3 shrink-0" />
                          {noRulesError}
                        </p>
                      )}

                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="mt-2"
                        onClick={addFilter}
                      >
                        <Plus className="size-3" />
                        {t("添加规则")}
                      </Button>

                      <p className="mt-2 text-10 leading-relaxed text-faint">
                        {t(
                          "采用 MQTT topic filter 语义：+ 匹配单级，# 匹配多级（只能位于最后一级）；输入时会即时校验并标出位置。分类只按 topic 匹配，不看 payload。",
                        )}
                      </p>
                    </div>

                    {submitError && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-11 text-destructive"
                      >
                        <AlertTriangle className="mt-[1px] size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 break-words">{submitError}</span>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        <DialogFooter>
          {selectedId !== "new" && pendingSwitch === null ? (
            <Button
              size="sm"
              variant="destructive-outline"
              onClick={handleDelete}
              disabled={submitting}
            >
              <Trash2 className="size-3.5" />
              {t("删除分类")}
            </Button>
          ) : (
            <span className="text-10 text-faint">
              {selectedId === "new"
                ? t("新建分类（尚未保存）")
                : t("未选择分类")}
            </span>
          )}
          <div className="flex-1" />
          <Button
            variant="outline"
            size="sm"
            onClick={requestClose}
            disabled={submitting}
          >
            {t("关闭")}
          </Button>
          <Button
            size="sm"
            onClick={() => void handleSave()}
            disabled={submitting || pendingSwitch !== null}
          >
            {submitting && <Loader2 className="size-3.5 animate-spin" />}
            {t("保存分类")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
