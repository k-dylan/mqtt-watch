import {
  COMPACT_HIDDEN_COLUMNS,
  MESSAGE_COLUMNS,
  OPTIONAL_MESSAGE_COLUMNS,
  gridTemplateForColumns,
  normalizeHiddenColumns,
  visibleMessageColumns,
} from "../../features/messages/message-columns";

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log("  ✓ " + label);
  } else {
    failed += 1;
    console.log("  ✗ FAIL " + label);
  }
}

console.log("\n== 报文列定义与显隐纯函数 ==");

check(
  "默认列顺序为 时间 / 服务 / Topic / 分类 / QoS / Retain / Payload",
  MESSAGE_COLUMNS.map((column) => column.id).join(",") ===
    "time,service,topic,category,qos,retain,payload",
);
check(
  "Topic 是唯一不可隐藏的列",
  OPTIONAL_MESSAGE_COLUMNS.length === 6 &&
    !new Set<string>(OPTIONAL_MESSAGE_COLUMNS.map((column) => column.id)).has(
      "topic",
    ) &&
    MESSAGE_COLUMNS.some((column) => column.id === "topic"),
);
check(
  "默认选择显示全部 7 列",
  visibleMessageColumns([]).length === 7 &&
    visibleMessageColumns([]).some((column) => column.id === "topic"),
);
check(
  "精简显示只隐藏 服务 / 分类 / QoS / Retain",
  COMPACT_HIDDEN_COLUMNS.join(",") === "service,category,qos,retain" &&
    visibleMessageColumns(COMPACT_HIDDEN_COLUMNS)
      .map((column) => column.id)
      .join(",") === "time,topic,payload",
);
check(
  "试图隐藏 Topic 会被忽略，其余全隐藏后只剩 Topic",
  normalizeHiddenColumns([
    "topic",
    "time",
    "service",
    "category",
    "qos",
    "retain",
    "payload",
  ]).length === 6 &&
    visibleMessageColumns([
      "time",
      "service",
      "category",
      "qos",
      "retain",
      "payload",
    ]).map((column) => column.id).join(",") === "topic",
);
check(
  "normalizeHiddenColumns 会去重并剔除非法值",
  normalizeHiddenColumns(["qos", "service", "qos", "topic", "bogus", 1]).join(
    ",",
  ) === "qos,service",
);
check(
  "normalizeHiddenColumns 遇非数组返回空",
  normalizeHiddenColumns(null).length === 0 &&
    normalizeHiddenColumns({ qos: true }).length === 0,
);

const allTemplate =
  "92px minmax(72px,1.7fr) minmax(110px,2.9fr) minmax(64px,1.4fr) 26px 42px minmax(88px,2.6fr)";
check(
  "默认 grid 模板保持原有 7 列宽度",
  gridTemplateForColumns(MESSAGE_COLUMNS) === allTemplate,
);
check(
  "精简显示的 grid 只剩 3 个列宽且不含被隐藏列",
  gridTemplateForColumns(
    visibleMessageColumns(COMPACT_HIDDEN_COLUMNS),
  ) === "92px minmax(110px,2.9fr) minmax(88px,2.6fr)",
);

console.log(`\nSUMMARY: ${passed} assertions passed, ${failed} failed`);
if (failed > 0) process.exit(1);
