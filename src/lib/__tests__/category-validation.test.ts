/**
 * 分类草稿校验纯函数单测（validateCategoryDraft / categoryRuleValues / draft helpers）。
 * 运行：bash src/lib/__tests__/run-store-limit.sh（会跑 __tests__ 下全部 *.test.ts）
 *
 * 统一口径：
 * - 空行忽略，不产生逐行错误；
 * - 仅当没有任何非空规则时，才给出唯一一条「至少添加一条 topic 匹配规则」；
 * - 非空规则才逐行报格式 / 重复错误；名称 trim 后为空报错。
 */
import { DEFAULT_CATEGORY_COLOR } from "../category-colors";
import type { Category } from "../types";
import {
  categoryRuleValues,
  draftFromCategory,
  serializeDraft,
  validateCategoryDraft,
  type CategoryDraft,
  type CategoryDraftFilter,
} from "../../features/categories/category-draft";

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log("  ✓ " + label);
  } else {
    failed += 1;
    console.log("  ✗ FAIL " + label + (detail === undefined ? "" : " :: " + JSON.stringify(detail)));
  }
}

function section(title: string): void {
  console.log("\n== " + title + " ==");
}

function row(key: string, value: string): CategoryDraftFilter {
  return { key, value };
}

function draft(
  name: string,
  values: string[],
  color = "#f97316",
): CategoryDraft {
  return {
    name,
    color,
    filters: values.map((value, index) => row(`r${index + 1}`, value)),
  };
}

function main(): void {
  /* ------------------------------------------------------------------ */
  section("1. 空行忽略：全空行只给一条「至少添加一条」，不逐行报错");
  {
    const allEmpty = validateCategoryDraft(draft("告警", ["", "   "]));
    check("全空行：name 正常 → name=null", allEmpty.name === null, allEmpty.name);
    check(
      "全空行：仅一条 rules 提示「至少添加一条 topic 匹配规则」",
      allEmpty.rules === "至少添加一条 topic 匹配规则",
      allEmpty.rules,
    );
    check("全空行：没有任何逐行错误", Object.keys(allEmpty.ruleErrors).length === 0, allEmpty.ruleErrors);
    check("全空行：invalid", allEmpty.valid === false);

    const noRows = validateCategoryDraft(draft("告警", []));
    check(
      "零行：同样只给「至少添加一条」，无逐行错误",
      noRows.rules === "至少添加一条 topic 匹配规则" &&
        Object.keys(noRows.ruleErrors).length === 0 &&
        noRows.valid === false,
      noRows,
    );

    const both = validateCategoryDraft(draft("  ", ["", "  "]));
    check(
      "名称为空 + 全空行：名称与「至少一条」各一条，无逐行错误",
      both.name === "请输入分类名称" &&
        both.rules === "至少添加一条 topic 匹配规则" &&
        Object.keys(both.ruleErrors).length === 0,
      both,
    );
  }

  /* ------------------------------------------------------------------ */
  section("2. 空行与有效规则混排：空行被忽略，不产生错误；valid=true");
  {
    const mixed = validateCategoryDraft(draft("告警", ["", " factory/+/alarm ", "   "]));
    check("有效规则 + 空行 → valid", mixed.valid === true, mixed);
    check("无逐行错误、无 rules 提示", Object.keys(mixed.ruleErrors).length === 0 && mixed.rules === null);
    check(
      "categoryRuleValues：去空白、去空行、保序",
      JSON.stringify(categoryRuleValues(draft("告警", ["", " factory/+/alarm ", "   ", " devices/# "]))) ===
        JSON.stringify(["factory/+/alarm", "devices/#"]),
    );
  }

  /* ------------------------------------------------------------------ */
  section("3. 非空规则格式错误：只在该行报错；不出现「至少添加一条」");
  {
    const invalid = validateCategoryDraft(
      draft("告警", ["", "factory/#/state", "a/b+c", ""]),
    );
    check("非空非法规则 → 对应行 key 有错误（第 2、3 行）", Boolean(invalid.ruleErrors.r2) && Boolean(invalid.ruleErrors.r3), invalid.ruleErrors);
    check("空行（r1/r4）不报错", !invalid.ruleErrors.r1 && !invalid.ruleErrors.r4);
    check(
      "格式错误来自 validateTopicFilter（包含通配符说明）",
      invalid.ruleErrors.r2.includes("通配符 #") && invalid.ruleErrors.r3.includes("通配符 +"),
      invalid.ruleErrors,
    );
    check("有非空规则时 rules=null（不显示「至少添加一条」）", invalid.rules === null, invalid.rules);
    check("invalid", invalid.valid === false);
    check("名称正常 → name=null", invalid.name === null);
  }

  /* ------------------------------------------------------------------ */
  section("4. 重复规则：仅重复的后出现行报错（trim 后比较），首行不报错");
  {
    const dup = validateCategoryDraft(draft("告警", ["a/+", " a/+ ", "a/+"]));
    check("首行不报错", !dup.ruleErrors.r1, dup.ruleErrors);
    check("第 2 行报「规则重复：a/+」", dup.ruleErrors.r2 === "规则重复：a/+", dup.ruleErrors);
    check("第 3 行也报重复", dup.ruleErrors.r3 === "规则重复：a/+", dup.ruleErrors);
    check("valid=false，rules=null", dup.valid === false && dup.rules === null);
    check("仅 2 条错误（不逐行空错误）", Object.keys(dup.ruleErrors).length === 2, dup.ruleErrors);
  }

  /* ------------------------------------------------------------------ */
  section("5. 名称 trim / 空名称 / 纯空白名称");
  {
    check("名称前后空白：合法", validateCategoryDraft(draft(" 告警 ", ["a/#"])).name === null);
    const blank = validateCategoryDraft(draft("   ", ["a/#"]));
    check("纯空白名称：name 报「请输入分类名称」、valid=false", blank.name === "请输入分类名称" && blank.valid === false, blank);
    check("纯空白名称仍保留规则校验结果（合法规则无行错误）", Object.keys(blank.ruleErrors).length === 0);
  }

  /* ------------------------------------------------------------------ */
  section("6. valid 与各错误字段口径一致（valid ⇔ 无任何错误）");
  {
    const samples: CategoryDraft[] = [
      draft("告警", ["a/#"]),
      draft("", ["a/#"]),
      draft("告警", [""]),
      draft("告警", ["bad/#/x"]),
      draft("告警", ["a/+", "a/+"]),
      draft("告警", ["", "a/+", "bad/+x"]),
      { name: "告警", color: "#f97316", filters: [] },
      draft("告警", ["", "", "a/#"]),
    ];
    const consistent = samples.every((sample) => {
      const result = validateCategoryDraft(sample);
      const hasAnyError =
        result.name !== null || result.rules !== null || Object.keys(result.ruleErrors).length > 0;
      return result.valid === !hasAnyError;
    });
    check("8 个样本：valid === !(name || rules || ruleErrors)", consistent);
  }

  /* ------------------------------------------------------------------ */
  section("7. draftFromCategory / serializeDraft / dirty 基线");
  {
    const category: Category = {
      id: "c1",
      name: "告警",
      color: "#F97316",
      filters: ["factory/+/alarm", "devices/#"],
    };
    const fromCategory = draftFromCategory(category);
    check("draftFromCategory：名称/颜色/规则值复制正确", fromCategory.name === "告警" && fromCategory.color === "#F97316" && JSON.stringify(fromCategory.filters.map((f) => f.value)) === JSON.stringify(["factory/+/alarm", "devices/#"]), fromCategory);
    check("每行有唯一 key", new Set(fromCategory.filters.map((f) => f.key)).size === 2);

    const empty = draftFromCategory({ ...category, filters: [] });
    check(
      "无规则分类 → 生成 1 个空行",
      empty.filters.length === 1 && empty.filters[0].value === "",
      empty.filters,
    );
    const fresh = draftFromCategory(null);
    check(
      "新建草稿 → 名称为空、默认色、1 个空行",
      fresh.name === "" && fresh.color === DEFAULT_CATEGORY_COLOR && fresh.filters.length === 1,
      fresh,
    );

    const baseline = serializeDraft(fromCategory);
    check("serializeDraft 稳定（未修改时 dirty=false）", serializeDraft(fromCategory) === baseline);
    check(
      "serializeDraft 颜色大小写归一（#f97316 与 #F97316 视为相同）",
      serializeDraft({ ...fromCategory, color: "#f97316" }) === baseline,
    );
    check(
      "修改规则值后 serializeDraft 变化（dirty=true）",
      serializeDraft({ ...fromCategory, filters: [{ ...fromCategory.filters[0], value: "x/#" }, fromCategory.filters[1]] }) !== baseline,
    );
    check(
      "draftFromCategory 不共享 category.filters 数组引用",
      (fromCategory.filters as unknown) !== (category.filters as unknown),
    );
  }

  console.log(`\nSUMMARY: ${passed} assertions passed, ${failed} failed (exitCode=${failed === 0 ? 0 : 1})`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
