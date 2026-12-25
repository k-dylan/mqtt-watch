import { DEFAULT_CATEGORY_COLOR } from "@/lib/category-colors";
import { validateTopicFilter } from "@/lib/topic-filter";
import { generateId } from "@/lib/utils";
import type { Category } from "@/lib/types";
import { t } from "@/lib/i18n";

export type CategoryDraftFilter = { key: string; value: string };
export type CategoryDraft = {
  name: string;
  color: string;
  filters: CategoryDraftFilter[];
};

export type CategoryDraftValidation = {
  /** 名称错误（始终计算；是否展示由调用方按 attempted 决定）。 */
  name: string | null;
  /** 逐行格式 / 重复错误，按行 key 索引。**空行忽略，不产生逐行错误**。 */
  ruleErrors: Record<string, string>;
  /** 没有任何非空规则时的唯一提示（此时不再逐行报错）。 */
  rules: string | null;
  valid: boolean;
};

export function draftFromCategory(cat: Category | null): CategoryDraft {
  return {
    name: cat?.name ?? "",
    color: cat?.color ?? DEFAULT_CATEGORY_COLOR,
    filters:
      cat && cat.filters.length > 0
        ? cat.filters.map((value) => ({ key: generateId("rule"), value }))
        : [{ key: generateId("rule"), value: "" }],
  };
}

export function serializeDraft(draft: CategoryDraft): string {
  return JSON.stringify({
    name: draft.name,
    color: draft.color.toLowerCase(),
    filters: draft.filters.map((row) => row.value),
  });
}

/** 保存时要提交的规则：去掉首尾空白、忽略空行、保持输入顺序。 */
export function categoryRuleValues(draft: CategoryDraft): string[] {
  return draft.filters
    .map((row) => row.value.trim())
    .filter((value) => value.length > 0);
}

/**
 * 分类草稿校验（渲染与 handleSave 共用）：
 * - 名称：trim 后为空 → 报错；
 * - 空行忽略：不参与校验、不逐行报错；
 * - 非空规则：格式错误（来自 validateTopicFilter）或与前面的有效规则重复 → 该行报错；
 * - 仅当没有任何非空规则时给出唯一一条 `rules` 提示（「至少添加一条 topic 匹配规则」）。
 */
export function validateCategoryDraft(draft: CategoryDraft): CategoryDraftValidation {
  const name = draft.name.trim().length === 0 ? t("请输入分类名称") : null;
  const ruleErrors: Record<string, string> = {};
  const seen = new Set<string>();
  let nonEmptyCount = 0;

  for (const row of draft.filters) {
    const value = row.value.trim();
    if (value.length === 0) continue; // 空行忽略
    nonEmptyCount += 1;

    const formatError = validateTopicFilter(value);
    if (formatError !== null) {
      ruleErrors[row.key] = formatError;
      continue;
    }
    if (seen.has(value)) {
      ruleErrors[row.key] = t("规则重复：{value}", { value });
      continue;
    }
    seen.add(value);
  }

  const rules = nonEmptyCount === 0 ? t("至少添加一条 topic 匹配规则") : null;
  return {
    name,
    ruleErrors,
    rules,
    valid: name === null && rules === null && Object.keys(ruleErrors).length === 0,
  };
}
