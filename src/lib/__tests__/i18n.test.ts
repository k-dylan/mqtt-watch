/**
 * 多语言回归：字典占位符一致、英文无中文残留、插值、切换与 system 解析。
 *
 * 运行：bash src/lib/__tests__/run-store-limit.sh
 */
import {
  EN_MESSAGES,
  getLocale,
  refreshSystemLocale,
  resolveLocale,
  setLanguagePreference,
  subscribeLocale,
  t,
} from "../i18n";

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

function placeholders(text: string): string {
  return [...text.matchAll(/\{(\w+)\}/g)]
    .map((match) => match[1])
    .sort()
    .join(",");
}

console.log("\n== 多语言 ==");

const keys = Object.keys(EN_MESSAGES) as (keyof typeof EN_MESSAGES)[];
const placeholderMismatch = keys.filter(
  (key) => placeholders(key) !== placeholders(EN_MESSAGES[key]),
);
const cjkInEnglish = keys.filter((key) => /[\u4e00-\u9fff]/.test(EN_MESSAGES[key]));

check("英文字典非空", keys.length > 0);
check(
  "中英文占位符一一对应",
  placeholderMismatch.length === 0,
  placeholderMismatch.slice(0, 5),
);
check("英文文案不含中文残留", cjkInEnglish.length === 0, cjkInEnglish.slice(0, 5));
check("所有英文条目都有内容", keys.every((key) => EN_MESSAGES[key].trim().length > 0));

check(
  "Node 测试环境（无 window）system 默认解析为中文",
  resolveLocale("system") === "zh-CN" && getLocale() === "zh-CN",
);
check("手动语言直接解析", resolveLocale("en-US") === "en-US" && resolveLocale("zh-CN") === "zh-CN");

let notified = 0;
const unsubscribe = subscribeLocale(() => {
  notified += 1;
});
setLanguagePreference("en-US");
check("切到英文后 t() 返回英文", getLocale() === "en-US" && t("设置") === "Settings");
check("切换会通知订阅者", notified === 1);
setLanguagePreference("en-US");
check("重复设置同一语言不重复通知", notified === 1);
unsubscribe();

check(
  "英文插值",
  t("已复制{label}", { label: "topic" }) === "Copied: topic" &&
    t("显示 {visible} / {scoped} 条报文", { visible: 12, scoped: 34 }) ===
      "Showing 12 / 34",
);
check("缺参时保留占位符", t("已复制{label}") === "Copied: {label}");
check(
  "切回中文后恢复中文并插值",
  (setLanguagePreference("zh-CN"), getLocale() === "zh-CN") &&
    t("设置") === "设置" &&
    t("已复制{label}", { label: "topic" }) === "已复制topic",
);

// Simulate a browser/OS language for the `system` branch. The Node test
// environment has no window, so both globals are stubbed and restored.
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
try {
  Object.defineProperty(globalThis, "navigator", {
    value: { language: "en-US", languages: ["en-US"] },
    configurable: true,
  });
  setLanguagePreference("system");
  check("system 跟随英文系统", getLocale() === "en-US");

  Object.defineProperty(globalThis, "navigator", {
    value: { language: "zh-Hans-CN", languages: ["zh-Hans-CN"] },
    configurable: true,
  });
  refreshSystemLocale();
  check("system 跟随中文系统（含繁体/地区变体）", getLocale() === "zh-CN" && resolveLocale("system") === "zh-CN");

  setLanguagePreference("en-US");
  Object.defineProperty(globalThis, "navigator", {
    value: { language: "zh-CN", languages: ["zh-CN"] },
    configurable: true,
  });
  refreshSystemLocale();
  check("手动选择的语言不受系统语言变化影响", getLocale() === "en-US");
} finally {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else delete (globalThis as unknown as Record<string, unknown>).window;
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else delete (globalThis as unknown as Record<string, unknown>).navigator;
  setLanguagePreference("zh-CN");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
