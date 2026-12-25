/** 发送区高度偏好的边界与默认值（Node 下运行）。 */
import {
  DEFAULT_SEND_PANEL_HEIGHT,
  MAX_SEND_PANEL_HEIGHT,
  MIN_SEND_PANEL_HEIGHT,
  clampSendPanelHeight,
  loadSendPanelHeight,
  saveSendPanelHeight,
} from "../send-panel-prefs";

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

console.log("\n== 发送区高度偏好 ==");
check(
  "默认高度在允许区间内",
  DEFAULT_SEND_PANEL_HEIGHT >= MIN_SEND_PANEL_HEIGHT &&
    DEFAULT_SEND_PANEL_HEIGHT <= MAX_SEND_PANEL_HEIGHT,
);
check("过小高度收敛到最小值", clampSendPanelHeight(10) === MIN_SEND_PANEL_HEIGHT);
check("过大高度收敛到最大值", clampSendPanelHeight(10_000) === MAX_SEND_PANEL_HEIGHT);
check("非有限值回退默认值", clampSendPanelHeight(Number.NaN) === DEFAULT_SEND_PANEL_HEIGHT);
check("可用空间不足时 min 优先", clampSendPanelHeight(300, 20) === MIN_SEND_PANEL_HEIGHT);
check("按当前可用空间收口", clampSendPanelHeight(500, 320) === 320);
check("合法值取整", clampSendPanelHeight(301.6, 500) === 302);

// Node 没有 localStorage 时应安全回退，不抛出。
check("无 localStorage 时 load 使用默认值", loadSendPanelHeight() === DEFAULT_SEND_PANEL_HEIGHT);
saveSendPanelHeight(300);
check("无 localStorage 时 save 不抛错", true);

console.log(`\n${failed === 0 ? "PASS" : "FAIL"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
