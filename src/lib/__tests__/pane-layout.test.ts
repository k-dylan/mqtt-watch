import {
  COLLAPSED_SIDEBAR_WIDTH,
  DEFAULT_PANE_WIDTHS,
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_TOPIC_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MAX_TOPIC_WIDTH,
  MIN_MESSAGE_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MIN_TOPIC_WIDTH,
  clampPaneWidths,
  loadPaneWidths,
  maxSidebarWidthFor,
  maxTopicWidthFor,
  normalizePaneWidths,
  samePaneWidths,
} from "../pane-layout";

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

console.log("\n== 三栏宽度约束 ==");

check(
  "默认宽度与旧版一致：232 / 240",
  DEFAULT_SIDEBAR_WIDTH === 232 &&
    DEFAULT_TOPIC_WIDTH === 240 &&
    samePaneWidths(DEFAULT_PANE_WIDTHS, { sidebarWidth: 232, topicWidth: 240 }),
);
check(
  "1440 宽时默认值保持不变",
  samePaneWidths(clampPaneWidths(DEFAULT_PANE_WIDTHS, 1440, false), DEFAULT_PANE_WIDTHS),
);
check(
  "1120 宽时默认值保持不变且右栏有最小宽度",
  samePaneWidths(clampPaneWidths(DEFAULT_PANE_WIDTHS, 1120, false), DEFAULT_PANE_WIDTHS) &&
    1120 - 232 - 240 >= MIN_MESSAGE_WIDTH,
);
check(
  "1440 宽时宽度上下限生效",
  samePaneWidths(
    clampPaneWidths({ sidebarWidth: 9999, topicWidth: 9999 }, 1440, false),
    { sidebarWidth: MAX_SIDEBAR_WIDTH, topicWidth: MAX_TOPIC_WIDTH },
  ),
);
check(
  "0 会被夹到最小宽度",
  samePaneWidths(
    clampPaneWidths({ sidebarWidth: -100, topicWidth: 0 }, 1440, false),
    { sidebarWidth: MIN_SIDEBAR_WIDTH, topicWidth: MIN_TOPIC_WIDTH },
  ),
);
check(
  "1120 宽时服务栏 360 / Topic 420 会让 Topic 收到 380，保证右栏 >= 380",
  (() => {
    const w = clampPaneWidths({ sidebarWidth: 360, topicWidth: 420 }, 1120, false);
    return w.sidebarWidth === 360 && w.topicWidth === 380 && 1120 - w.sidebarWidth - w.topicWidth >= MIN_MESSAGE_WIDTH;
  })(),
);
check(
  "折叠服务栏后 Topic 可用宽度上限恢复为 420",
  (() => {
    const w = clampPaneWidths({ sidebarWidth: 360, topicWidth: 420 }, 1120, true);
    return w.sidebarWidth === 360 && w.topicWidth === 420 &&
      1120 - COLLAPSED_SIDEBAR_WIDTH - w.topicWidth >= MIN_MESSAGE_WIDTH;
  })(),
);
check(
  "折叠时仍保留展开后的 sidebarWidth 偏好",
  clampPaneWidths({ sidebarWidth: 310, topicWidth: 250 }, 1120, true).sidebarWidth === 310,
);
check(
  "sidebar 上限受窗口宽度限制（800 宽时不是 360）",
  maxSidebarWidthFor(800) === 800 - MIN_TOPIC_WIDTH - MIN_MESSAGE_WIDTH,
  maxSidebarWidthFor(800),
);
check(
  "topic 上限随当前 sidebarWidth 变化",
  maxTopicWidthFor(1120, 360, false) === 380 &&
    maxTopicWidthFor(1120, 232, false) === MAX_TOPIC_WIDTH,
);
check(
  "normalizePaneWidths 对非法值回退默认",
  samePaneWidths(normalizePaneWidths(null), DEFAULT_PANE_WIDTHS) &&
    samePaneWidths(
      normalizePaneWidths({ sidebarWidth: "bad", topicWidth: Number.NaN }),
      DEFAULT_PANE_WIDTHS,
    ),
);
check(
  "normalizePaneWidths 对越界/小数夹取并取整",
  samePaneWidths(
    normalizePaneWidths({ sidebarWidth: 9999.2, topicWidth: 1.4 }),
    { sidebarWidth: MAX_SIDEBAR_WIDTH, topicWidth: MIN_TOPIC_WIDTH },
  ),
);
check(
  "无 localStorage 时 loadPaneWidths 返回默认值",
  samePaneWidths(loadPaneWidths(), DEFAULT_PANE_WIDTHS),
);

console.log(`\nSUMMARY: ${passed} assertions passed, ${failed} failed`);
if (failed > 0) process.exit(1);
