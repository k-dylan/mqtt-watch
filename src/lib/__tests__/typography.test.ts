/**
 * 文字样式回归：字号可选值 / 默认值 / 字体栈完整性 / cn 字号冲突合并。
 *
 * 运行：bash src/lib/__tests__/run-store-limit.sh
 */
import { cn } from "../utils";
import {
  DEFAULT_MONO_FONT_SIZE,
  DEFAULT_TYPOGRAPHY,
  DEFAULT_UI_FONT_SIZE,
  MONO_FONT_OPTIONS,
  MONO_FONT_SIZE_OPTIONS,
  MONO_FONT_STACKS,
  UI_FONT_OPTIONS,
  UI_FONT_SIZE_OPTIONS,
  UI_FONT_STACKS,
  isMonoFontSize,
  isUiFontSize,
} from "../typography-options";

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

console.log("\n== 文字样式偏好 ==");

check(
  "默认字号与现状一致：界面 12px、报文/代码 11.5px",
  DEFAULT_UI_FONT_SIZE === 12 &&
    DEFAULT_MONO_FONT_SIZE === 11.5 &&
    DEFAULT_TYPOGRAPHY.uiFontSize === 12 &&
    DEFAULT_TYPOGRAPHY.monoFontSize === 11.5,
);
check(
  "默认字体均为系统字体预设",
  DEFAULT_TYPOGRAPHY.uiFont === "system" && DEFAULT_TYPOGRAPHY.monoFont === "system",
);
check(
  "界面字号可选 11 / 12 / 13 / 14",
  UI_FONT_SIZE_OPTIONS.join(",") === "11,12,13,14",
);
check(
  "报文/代码字号可选 10–16 并包含 11.5",
  MONO_FONT_SIZE_OPTIONS.join(",") === "10,11,11.5,12,13,14,15,16",
);
check(
  "字号范围判断只接受列出的值",
  isUiFontSize(12) &&
    !isUiFontSize(10.5) &&
    !isUiFontSize(14.5) &&
    isMonoFontSize(11.5) &&
    !isMonoFontSize(9.5) &&
    !isMonoFontSize(16.5),
);
check(
  "界面字体每个选项都有专属字体栈",
  UI_FONT_OPTIONS.length === 4 &&
    new Set(UI_FONT_OPTIONS.map((option) => option.value)).size === 4 &&
    UI_FONT_OPTIONS.every((option) => Boolean(UI_FONT_STACKS[option.value])) &&
    UI_FONT_STACKS.songti !== UI_FONT_STACKS.system &&
    UI_FONT_STACKS.kaiti !== UI_FONT_STACKS.pingfang,
);
check(
  "等宽字体每个选项都有专属字体栈并带中文回退",
  MONO_FONT_OPTIONS.length === 4 &&
    new Set(MONO_FONT_OPTIONS.map((option) => option.value)).size === 4 &&
    MONO_FONT_OPTIONS.every((option) => MONO_FONT_STACKS[option.value].includes("PingFang SC")) &&
    MONO_FONT_STACKS.monaco.startsWith("Monaco"),
);
check(
  "cn 仍能正确合并自定义字号（后写覆盖先写）",
  cn("text-12", "text-11-5") === "text-11-5" &&
    cn("text-12 text-foreground", "text-destructive") === "text-12 text-destructive",
);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
