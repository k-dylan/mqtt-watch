import {
  COMPACT_HIDDEN_COLUMNS,
  DEFAULT_MESSAGE_COLUMN_WIDTHS,
  MESSAGE_COLUMNS,
  MESSAGE_COLUMN_MIN_WIDTHS,
  OPTIONAL_MESSAGE_COLUMNS,
  captureColumnWidthsFromMeasurement,
  gridTemplateForColumns,
  normalizeColumnWidths,
  normalizeHiddenColumns,
  resizeAdjacentColumnWidths,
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

console.log("\n== 表头列宽拖动纯函数 ==");

check(
  "默认权重表覆盖全部 7 列且每列都高于最小宽度",
  MESSAGE_COLUMNS.every(
    (column) =>
      DEFAULT_MESSAGE_COLUMN_WIDTHS[column.id] >=
      MESSAGE_COLUMN_MIN_WIDTHS[column.id],
  ) &&
    Object.keys(DEFAULT_MESSAGE_COLUMN_WIDTHS).length === MESSAGE_COLUMNS.length,
);
check(
  "自定义列宽后全部使用带最小宽度保底的 minmax(minpx, wfr) 模板",
  gridTemplateForColumns(MESSAGE_COLUMNS, DEFAULT_MESSAGE_COLUMN_WIDTHS) ===
    "minmax(64px, 92fr) minmax(72px, 148fr) minmax(110px, 252fr) minmax(64px, 122fr) minmax(26px, 26fr) minmax(42px, 42fr) minmax(88px, 226fr)",
);
check(
  "精简显示的自定义列宽只输出可见的 3 列",
  gridTemplateForColumns(
    visibleMessageColumns(COMPACT_HIDDEN_COLUMNS),
    DEFAULT_MESSAGE_COLUMN_WIDTHS,
  ) === "minmax(64px, 92fr) minmax(110px, 252fr) minmax(88px, 226fr)",
);
check(
  "精简列捕获时可见列用实际像素、隐藏列按同一比例缩放",
  (() => {
    const captured = captureColumnWidthsFromMeasurement(
      { time: 180, topic: 400, payload: 328 },
      DEFAULT_MESSAGE_COLUMN_WIDTHS,
    );
    const scale = (180 + 400 + 328) / (92 + 252 + 226);
    return (
      captured.time === 180 &&
      captured.topic === 400 &&
      captured.payload === 328 &&
      Math.abs(captured.service - 148 * scale) < 0.001 &&
      Math.abs(captured.qos - 26 * scale) < 0.001 &&
      Math.abs(captured.retain - 42 * scale) < 0.001
    );
  })(),
);
check(
  "无测量值时捕获保留上次权重，不修改传入对象",
  (() => {
    const previous = { ...DEFAULT_MESSAGE_COLUMN_WIDTHS, time: 111 };
    const captured = captureColumnWidthsFromMeasurement({}, previous);
    return captured.time === 111 && previous.time === 111 && captured !== previous;
  })(),
);
check(
  "normalizeColumnWidths 无有效值返回 null",
  normalizeColumnWidths(null) === null &&
    normalizeColumnWidths({}) === null &&
    normalizeColumnWidths({ time: "wide", topic: -1 }) === null,
);
const normalizedWidths = normalizeColumnWidths({ time: 130.456, qos: 30 });
check(
  "normalizeColumnWidths 对部分偏好补齐其余默认权重并保留两位小数",
  normalizedWidths != null &&
    normalizedWidths.time === 130.46 &&
    normalizedWidths.qos === 30 &&
    normalizedWidths.topic === DEFAULT_MESSAGE_COLUMN_WIDTHS.topic,
);

const resizedRight = resizeAdjacentColumnWidths(
  DEFAULT_MESSAGE_COLUMN_WIDTHS,
  "time",
  "topic",
  40,
);
check(
  "向右拖 40px：左列 +40、右列 -40、其他列不变",
  resizedRight.time === 132 &&
    resizedRight.topic === 212 &&
    resizedRight.service === DEFAULT_MESSAGE_COLUMN_WIDTHS.service &&
    resizedRight.payload === DEFAULT_MESSAGE_COLUMN_WIDTHS.payload,
);
check(
  "相邻列拖动总宽守恒",
  resizedRight.time + resizedRight.topic ===
    DEFAULT_MESSAGE_COLUMN_WIDTHS.time +
      DEFAULT_MESSAGE_COLUMN_WIDTHS.topic,
);
check(
  "左列被夹到最小宽度（时间 64）",
  (() => {
    const clamped = resizeAdjacentColumnWidths(
      DEFAULT_MESSAGE_COLUMN_WIDTHS,
      "time",
      "topic",
      -9999,
    );
    return clamped.time === 64 && clamped.topic === 280;
  })(),
);
check(
  "右列被夹到最小宽度（Topic 110）",
  (() => {
    const clamped = resizeAdjacentColumnWidths(
      DEFAULT_MESSAGE_COLUMN_WIDTHS,
      "time",
      "topic",
      9999,
    );
    return clamped.time === 234 && clamped.topic === 110;
  })(),
);
check(
  "已在最小宽度以下时只允许往大拖",
  (() => {
    const below = { ...DEFAULT_MESSAGE_COLUMN_WIDTHS, time: 50, topic: 120 };
    return (
      resizeAdjacentColumnWidths(below, "time", "topic", -20) === below &&
      resizeAdjacentColumnWidths(below, "time", "topic", 10).time === 60
    );
  })(),
);

console.log(`\nSUMMARY: ${passed} assertions passed, ${failed} failed`);
if (failed > 0) process.exit(1);
