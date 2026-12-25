/**
 * 每连接上限裁剪回归测试（真实 store 逻辑，Node 下运行，不依赖浏览器/Tauri）。
 *
 * 运行：bash src/lib/__tests__/run-store-limit.sh
 * 或手动：
 *   esbuild src/lib/__tests__/store-limit.test.ts --bundle --platform=node --format=cjs \
 *     --outfile=/tmp/store-limit.test.cjs && node /tmp/store-limit.test.cjs
 *
 * 覆盖：
 * - trimMessagesByLimit 纯函数（每连接保留 id 最大的 N 条、全局升序、未超限返回原引用）；
 * - ingestBatch：limit=1000 连续接收 1005 → 1000（6..1005），再收到 1010 → 1000（11..1010）；
 * - 多连接各自计数（总数可 > limit）、乱序/重复批次；
 * - 选中报文被裁掉 → 同一 set 清空选中并关闭详情；
 * - refreshMessages 快照 + 请求期间事件 merge 后裁剪（含改上限 / 多连接）；
 * - 暂停时：快照合并后裁剪 + 冻结过滤、暂停期间只计数不入列、按连接上限饱和、
 *   resumeFeed 合并后裁剪并清理失效选中；
 * - unseen（回到最新）计数受裁剪约束不越界。
 */
import { api } from "../ipc";
import { countUnseenMessages } from "../filter";
import { trimMessagesByLimit, useApp } from "../store";
import type { MessageDto } from "../types";
import { DEFAULT_TYPOGRAPHY } from "../typography-options";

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

const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64");
const state = () => useApp.getState();
const idsOf = (messages: MessageDto[]): number[] => messages.map((m) => m.id);
const idsFor = (connectionId: string): number[] =>
  idsOf(state().messages.filter((m) => m.connectionId === connectionId));
const isAscending = (ids: number[]): boolean =>
  ids.every((id, index) => index === 0 || ids[index - 1] < id);

function msg(overrides: Partial<MessageDto> & { id: number }): MessageDto {
  const { id, ...rest } = overrides;
  return {
    id,
    connectionId: "c1",
    receivedAt: 1_700_000_000_000 + id,
    topic: `t/${id}`,
    qos: 0,
    retain: false,
    payloadBase64: b64(`m-${id}`),
    payloadBytes: 3,
    categoryIds: [],
    processingStatus: "original",
    processedPayloadBase64: null,
    processedPayloadBytes: null,
    processingError: null,
    ...rest,
  };
}

function batch(startId: number, count: number, connectionId = "c1"): MessageDto[] {
  return Array.from({ length: count }, (_, index) =>
    msg({ id: startId + index, connectionId }),
  );
}

/** 只重置公共 store 状态；模块级事件日志/序号无需重置（快照按 startEpoch 比较）。 */
function resetStore(limit: number): void {
  useApp.setState({
    preferences: {
      messageLimitPerConnection: limit,
      theme: "system",
      language: "system",
      ...DEFAULT_TYPOGRAPHY,
    },
    messages: [],
    messagesStatus: "ready",
    messagesError: null,
    syncing: false,
    resuming: false,
    paused: false,
    pausedAtId: 0,
    pausedCount: 0,
    selectedMessageId: null,
    detailOpen: false,
    connectionFilter: null,
    topicFilter: null,
    categoryMode: "all",
    categoryIds: [],
    keyword: "",
    keywordInput: "",
  });
}

async function main(): Promise<void> {
  /* ------------------------------------------------------------------ */
  section("1. trimMessagesByLimit：每连接保留 id 最大的 N 条，保持全局 id 升序");
  {
    const mixed = Array.from({ length: 10 }, (_, i) =>
      msg({ id: i + 1, connectionId: (i + 1) % 2 === 1 ? "c1" : "c2" }),
    );
    const trimmed = trimMessagesByLimit(mixed, 3);
    check(
      "mixed：c1 留 5,7,9；c2 留 6,8,10；全局升序",
      JSON.stringify(idsOf(trimmed)) === JSON.stringify([5, 6, 7, 8, 9, 10]),
      idsOf(trimmed),
    );
    check(
      "每连接各 3 条",
      trimmed.filter((m) => m.connectionId === "c1").length === 3 &&
        trimmed.filter((m) => m.connectionId === "c2").length === 3,
    );
    check("保留原对象引用", trimmed.includes(mixed[4]) && trimmed.includes(mixed[9]));
    check("未超限返回同一引用", trimMessagesByLimit(mixed, 10) === mixed);
    check("空数组安全", trimMessagesByLimit([], 5).length === 0);
    check(
      "单连接留尾部 6..8",
      JSON.stringify(idsOf(trimMessagesByLimit(batch(1, 8), 3))) ===
        JSON.stringify([6, 7, 8]),
    );
    check(
      "limit=1：每连接只留最新（9,10）",
      JSON.stringify(idsOf(trimMessagesByLimit(mixed, 1))) === JSON.stringify([9, 10]),
    );
    check("不修改入参数组", mixed.length === 10);
  }

  /* ------------------------------------------------------------------ */
  section("2. ingestBatch：limit=1000 连续接收 1005 → 1000（6..1005），再收到 1010 → 1000（11..1010）");
  {
    resetStore(1000);
    state().ingestBatch(batch(1, 1005));
    let s = state();
    check("第 1 批后正好 1000 条", s.messages.length === 1000, s.messages.length);
    check(
      "保留最新 1000 条（first=6, last=1005）",
      idsOf(s.messages)[0] === 6 && idsOf(s.messages).at(-1) === 1005,
      { first: idsOf(s.messages)[0], last: idsOf(s.messages).at(-1) },
    );
    check("全局 id 升序", isAscending(idsOf(s.messages)));

    state().ingestBatch(batch(1006, 5));
    s = state();
    check(
      "增量 5 条后仍 1000 条（first=11, last=1010）",
      s.messages.length === 1000 &&
        idsOf(s.messages)[0] === 11 &&
        idsOf(s.messages).at(-1) === 1010,
      { n: s.messages.length, first: idsOf(s.messages)[0], last: idsOf(s.messages).at(-1) },
    );
    check("单连接条数 = 上限", s.messages.filter((m) => m.connectionId === "c1").length === 1000);

    state().ingestBatch([msg({ id: 1010 }), msg({ id: 1009 })]);
    s = state();
    check(
      "重复 / 旧 id 被忽略",
      s.messages.length === 1000 && idsOf(s.messages)[0] === 11 && idsOf(s.messages).at(-1) === 1010,
    );

    state().ingestBatch([msg({ id: 1012 }), msg({ id: 1011 })]);
    s = state();
    check(
      "乱序批次排序后裁剪（13..1012）",
      s.messages.length === 1000 &&
        idsOf(s.messages)[0] === 13 &&
        idsOf(s.messages).at(-1) === 1012 &&
        isAscending(idsOf(s.messages)),
      { first: idsOf(s.messages)[0], last: idsOf(s.messages).at(-1) },
    );

    // 模拟 80ms 批量、每批 50 条 × 30 批 = 1500 条
    resetStore(1000);
    for (let index = 0; index < 30; index += 1) {
      state().ingestBatch(batch(1 + index * 50, 50));
    }
    s = state();
    check(
      "30 批 × 50 条 → 1000 条（501..1500）",
      s.messages.length === 1000 &&
        idsOf(s.messages)[0] === 501 &&
        idsOf(s.messages).at(-1) === 1500,
      { n: s.messages.length, first: idsOf(s.messages)[0], last: idsOf(s.messages).at(-1) },
    );
    check("全连接 1000 条", s.messages.filter((m) => m.connectionId === "c1").length === 1000);
  }

  /* ------------------------------------------------------------------ */
  section("3. 多连接：每连接各自保留上限（总数可 > limit）");
  {
    resetStore(5);
    state().ingestBatch(
      Array.from({ length: 20 }, (_, i) =>
        msg({ id: i + 1, connectionId: (i + 1) % 2 === 1 ? "c1" : "c2" }),
      ),
    );
    let s = state();
    check(
      "c1 留 11,13,15,17,19；c2 留 12,14,16,18,20",
      JSON.stringify(idsFor("c1")) === JSON.stringify([11, 13, 15, 17, 19]) &&
        JSON.stringify(idsFor("c2")) === JSON.stringify([12, 14, 16, 18, 20]),
      { c1: idsFor("c1"), c2: idsFor("c2") },
    );
    check(
      "合并后全局升序 11..20，共 10 条（2 × limit）",
      JSON.stringify(idsOf(s.messages)) ===
        JSON.stringify([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]),
      idsOf(s.messages),
    );
    state().ingestBatch([
      msg({ id: 21, connectionId: "c1" }),
      msg({ id: 22, connectionId: "c2" }),
      msg({ id: 23, connectionId: "c1" }),
      msg({ id: 24, connectionId: "c2" }),
      msg({ id: 25, connectionId: "c1" }),
    ]);
    check(
      "继续只追加 c1/c2 各 3 条 → 各保留最新 5 条",
      JSON.stringify(idsFor("c1")) === JSON.stringify([17, 19, 21, 23, 25]) &&
        JSON.stringify(idsFor("c2")) === JSON.stringify([16, 18, 20, 22, 24]),
      { c1: idsFor("c1"), c2: idsFor("c2") },
    );

    resetStore(3);
    state().ingestBatch([
      msg({ id: 1, connectionId: "c1" }),
      msg({ id: 2, connectionId: "c1" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 4, connectionId: "c2" }),
      msg({ id: 5, connectionId: "c2" }),
      msg({ id: 6, connectionId: "c2" }),
    ]);
    check("两个连接各 3 条 → 总数 6 可超过 limit=3", state().messages.length === 6);
    state().ingestBatch([msg({ id: 7, connectionId: "c2" })]);
    s = state();
    check(
      "c2 超限只裁 c2 最旧（4），c1 不动",
      JSON.stringify(idsFor("c1")) === JSON.stringify([1, 2, 3]) &&
        JSON.stringify(idsFor("c2")) === JSON.stringify([5, 6, 7]),
      { c1: idsFor("c1"), c2: idsFor("c2") },
    );
    check("总数仍 6、全局升序", s.messages.length === 6 && isAscending(idsOf(s.messages)));
  }

  /* ------------------------------------------------------------------ */
  section("4. 选中报文被裁掉 → 同一个 set 清空选择并关闭详情");
  {
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    useApp.setState({ selectedMessageId: 3, detailOpen: true });
    state().ingestBatch([msg({ id: 6 })]);
    let s = state();
    check(
      "选中 3 仍在 2..6 内 → 保留选中与详情",
      s.selectedMessageId === 3 && s.detailOpen === true,
      { sel: s.selectedMessageId, open: s.detailOpen },
    );
    state().ingestBatch([msg({ id: 7 }), msg({ id: 8 })]);
    s = state();
    check(
      "选中 3 被裁掉（4..8）→ 清空选中并关闭详情",
      s.selectedMessageId === null && s.detailOpen === false && idsOf(s.messages)[0] === 4,
      { sel: s.selectedMessageId, open: s.detailOpen, ids: idsOf(s.messages) },
    );
    useApp.setState({ selectedMessageId: 8, detailOpen: true });
    state().ingestBatch([msg({ id: 9 })]);
    s = state();
    check(
      "较新的选中 8 在 5..9 内 → 继续保留",
      s.selectedMessageId === 8 && s.detailOpen === true && idsOf(s.messages)[0] === 5,
    );

    resetStore(3);
    state().ingestBatch([
      msg({ id: 1, connectionId: "c1" }),
      msg({ id: 2, connectionId: "c1" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 4, connectionId: "c2" }),
      msg({ id: 5, connectionId: "c2" }),
      msg({ id: 6, connectionId: "c2" }),
    ]);
    useApp.setState({ selectedMessageId: 1, detailOpen: true });
    state().ingestBatch([msg({ id: 7, connectionId: "c2" })]);
    s = state();
    check(
      "别的连接被裁不影响当前选中（c2 裁 4，c1 的 1 仍在）",
      s.selectedMessageId === 1 && s.detailOpen === true,
      { sel: s.selectedMessageId, c1: idsFor("c1"), c2: idsFor("c2") },
    );
    state().ingestBatch([msg({ id: 8, connectionId: "c1" })]);
    s = state();
    check(
      "本连接被裁（c1 裁 1）→ 清空选中并关闭详情",
      s.selectedMessageId === null && s.detailOpen === false,
      { sel: s.selectedMessageId, c1: idsFor("c1") },
    );
  }

  /* ------------------------------------------------------------------ */
  section("5. refreshMessages：快照 + 请求期间事件 merge 后裁剪（非暂停）");
  {
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    useApp.setState({ selectedMessageId: 4, detailOpen: true });
    api.getMessages = async () => {
      // 请求进行中到达的事件（epoch > startEpoch）
      state().ingestBatch([msg({ id: 9 }), msg({ id: 10 }), msg({ id: 11 })]);
      return batch(4, 5); // 快照 4..8
    };
    let result = await state().refreshMessages("background");
    let s = state();
    check("refresh 成功", result === "ok", result);
    check(
      "merged 4..8 + 事件 9..11 裁剪为 7..11",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([7, 8, 9, 10, 11]),
      idsOf(s.messages),
    );
    check(
      "被裁掉的选中 4 → 清空选中、关闭详情",
      s.selectedMessageId === null && s.detailOpen === false,
      { sel: s.selectedMessageId, open: s.detailOpen },
    );
    check("非暂停状态：pausedCount 0", s.paused === false && s.pausedCount === 0);

    // 防御：快照自身超限也应裁剪
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    api.getMessages = async () => batch(1, 8);
    result = await state().refreshMessages("background");
    s = state();
    check(
      "超限快照（1..8）→ 裁剪为 4..8",
      result === "ok" && JSON.stringify(idsOf(s.messages)) === JSON.stringify([4, 5, 6, 7, 8]),
      idsOf(s.messages),
    );

    // 多连接：merge 后按连接裁剪
    resetStore(3);
    state().ingestBatch([
      msg({ id: 1, connectionId: "c1" }),
      msg({ id: 2, connectionId: "c2" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 4, connectionId: "c2" }),
    ]);
    api.getMessages = async () => {
      state().ingestBatch([
        msg({ id: 7, connectionId: "c1" }),
        msg({ id: 8, connectionId: "c2" }),
        msg({ id: 9, connectionId: "c1" }),
      ]);
      return [
        msg({ id: 3, connectionId: "c1" }),
        msg({ id: 5, connectionId: "c1" }),
        msg({ id: 4, connectionId: "c2" }),
        msg({ id: 6, connectionId: "c2" }),
      ];
    };
    result = await state().refreshMessages("background");
    s = state();
    check(
      "多连接 merge：c1→[5,7,9]，c2→[4,6,8]",
      JSON.stringify(idsFor("c1")) === JSON.stringify([5, 7, 9]) &&
        JSON.stringify(idsFor("c2")) === JSON.stringify([4, 6, 8]),
      { c1: idsFor("c1"), c2: idsFor("c2") },
    );
    check(
      "合并后总数 6 = 2 × limit，全局升序",
      result === "ok" && s.messages.length === 6 && isAscending(idsOf(s.messages)),
      idsOf(s.messages),
    );
  }

  /* ------------------------------------------------------------------ */
  section("6. 改上限后：快照 + 期间事件合并仍按新上限裁剪");
  {
    resetStore(10);
    state().ingestBatch(batch(1, 10));
    useApp.setState({
      selectedMessageId: 2,
      detailOpen: true,
      preferences: {
        messageLimitPerConnection: 4,
        theme: "system",
        language: "system",
        ...DEFAULT_TYPOGRAPHY,
      },
    });
    api.getMessages = async () => {
      state().ingestBatch([msg({ id: 11 }), msg({ id: 12 })]);
      return batch(7, 4); // 7..10
    };
    const result = await state().refreshMessages("background");
    const s = state();
    check(
      "新上限 4 生效：merged 7..10 + 事件 11,12 → 9..12",
      result === "ok" && JSON.stringify(idsOf(s.messages)) === JSON.stringify([9, 10, 11, 12]),
      idsOf(s.messages),
    );
    check(
      "selected 2 被裁 → 清空选中、关闭详情",
      s.selectedMessageId === null && s.detailOpen === false,
    );
    check("pausedCount 0", s.paused === false && s.pausedCount === 0);
  }

  /* ------------------------------------------------------------------ */
  section("7. 暂停 + 快照：合并后裁剪、冻结视图、暂停计数饱和、恢复再裁");
  {
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    useApp.setState({ selectedMessageId: 2, detailOpen: true });
    state().pauseFeed();
    check("暂停于 id=5，暂停计数 0", state().pausedAtId === 5 && state().pausedCount === 0);

    api.getMessages = async () => {
      state().ingestBatch([msg({ id: 9 }), msg({ id: 10 })]); // 暂停中：只计数
      return batch(4, 5); // 快照 4..8
    };
    let result = await state().refreshMessages("background");
    let s = state();
    check("暂停中 refresh 成功且仍暂停", result === "ok" && s.paused === true, result);
    check(
      "merged 4..10 → 裁剪为 6..10，冻结过滤后为空（旧行全部被裁）",
      s.messages.length === 0,
      idsOf(s.messages),
    );
    check("暂停计数 = 可恢复新报文 5（按上限饱和）", s.pausedCount === 5, s.pausedCount);
    check(
      "选中 2 被裁 → 清空选中、关闭详情",
      s.selectedMessageId === null && s.detailOpen === false,
      { sel: s.selectedMessageId, open: s.detailOpen },
    );

    state().ingestBatch(batch(11, 10)); // 暂停中再来 10 条
    s = state();
    check("暂停期间不追加报文（仍为空）", s.messages.length === 0);
    check("暂停计数继续饱和在 5", s.pausedCount === 5, s.pausedCount);

    // 恢复：快照 16..20；请求期间又到 21 → 合并后 16..21 裁为 17..21
    api.getMessages = async () => {
      state().ingestBatch([msg({ id: 21 })]);
      return batch(16, 5);
    };
    await state().resumeFeed();
    s = state();
    check(
      "恢复 merge（16..20 + 21）裁剪为 17..21",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([17, 18, 19, 20, 21]),
      idsOf(s.messages),
    );
    check(
      "恢复后暂停标志与计数清零",
      s.paused === false && s.pausedAtId === 0 && s.pausedCount === 0 && s.resuming === false,
      { paused: s.paused, pausedAtId: s.pausedAtId, pausedCount: s.pausedCount },
    );
  }

  /* ------------------------------------------------------------------ */
  section("8. 暂停 + 快照（保留部分旧行）：冻结、选中保留→恢复后失效");
  {
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    useApp.setState({ selectedMessageId: 4, detailOpen: true });
    state().pauseFeed();

    api.getMessages = async () => {
      state().ingestBatch([msg({ id: 8 })]);
      return batch(3, 5); // 3..7
    };
    let result = await state().refreshMessages("background");
    let s = state();
    check(
      "merged 3..8 → 裁剪 4..8 → 冻结 4..5",
      result === "ok" && JSON.stringify(idsOf(s.messages)) === JSON.stringify([4, 5]),
      idsOf(s.messages),
    );
    check("暂停计数 = 新报文 6,7,8 共 3 条", s.pausedCount === 3, s.pausedCount);
    check(
      "选中 4 仍在冻结视图内 → 保留选中与详情",
      s.selectedMessageId === 4 && s.detailOpen === true,
      { sel: s.selectedMessageId, open: s.detailOpen },
    );

    state().ingestBatch(batch(9, 8));
    s = state();
    check(
      "暂停期间继续接收不追加（仍 4..5）",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([4, 5]),
      idsOf(s.messages),
    );
    check("暂停计数饱和到 5", s.pausedCount === 5, s.pausedCount);

    api.getMessages = async () => batch(12, 5); // 12..16
    await state().resumeFeed();
    s = state();
    check(
      "恢复后为最新 5 条 12..16",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([12, 13, 14, 15, 16]),
      idsOf(s.messages),
    );
    check(
      "恢复后选中 4 已被裁 → 清空选中、关闭详情",
      s.selectedMessageId === null && s.detailOpen === false,
      { sel: s.selectedMessageId, open: s.detailOpen },
    );
    check("暂停计数清零", s.paused === false && s.pausedCount === 0);
  }

  /* ------------------------------------------------------------------ */
  section("9. 暂停计数按连接分别饱和（多连接）");
  {
    resetStore(3);
    state().ingestBatch([
      msg({ id: 1, connectionId: "c1" }),
      msg({ id: 2, connectionId: "c1" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 4, connectionId: "c2" }),
      msg({ id: 5, connectionId: "c2" }),
      msg({ id: 6, connectionId: "c2" }),
    ]);
    state().pauseFeed(); // P = 6
    state().ingestBatch([
      msg({ id: 7, connectionId: "c1" }),
      msg({ id: 8, connectionId: "c2" }),
      msg({ id: 9, connectionId: "c1" }),
      msg({ id: 10, connectionId: "c2" }),
      msg({ id: 11, connectionId: "c1" }),
      msg({ id: 12, connectionId: "c2" }),
      msg({ id: 13, connectionId: "c1" }),
    ]);
    let s = state();
    check(
      "c1 新 4 条→3，c2 新 3 条→3，暂停计数 = 6",
      s.pausedCount === 6,
      s.pausedCount,
    );
    check("暂停期间冻结视图仍为 1..6", JSON.stringify(idsOf(s.messages)) === JSON.stringify([1, 2, 3, 4, 5, 6]), idsOf(s.messages));
    state().ingestBatch([
      msg({ id: 14, connectionId: "c2" }),
      msg({ id: 15, connectionId: "c2" }),
    ]);
    s = state();
    check("c2 也饱和 → 暂停计数仍 6", s.pausedCount === 6, s.pausedCount);

    api.getMessages = async () => [
      msg({ id: 9, connectionId: "c1" }),
      msg({ id: 11, connectionId: "c1" }),
      msg({ id: 13, connectionId: "c1" }),
      msg({ id: 12, connectionId: "c2" }),
      msg({ id: 14, connectionId: "c2" }),
      msg({ id: 15, connectionId: "c2" }),
    ];
    await state().resumeFeed();
    s = state();
    check(
      "恢复为各连接最新 3 条：c1 [9,11,13] / c2 [12,14,15]",
      JSON.stringify(idsFor("c1")) === JSON.stringify([9, 11, 13]) &&
        JSON.stringify(idsFor("c2")) === JSON.stringify([12, 14, 15]),
      { c1: idsFor("c1"), c2: idsFor("c2") },
    );
    check(
      "恢复后新增可见 6 条 = 恢复前暂停计数 6",
      s.messages.filter((m) => m.id > 6).length === 6 &&
        s.paused === false &&
        s.pausedCount === 0,
      { ids: idsOf(s.messages), paused: s.paused, pausedCount: s.pausedCount },
    );
  }

  /* ------------------------------------------------------------------ */
  section("10. 回到最新计数（unseen）：受裁剪约束，不超上限也不漏算到 0");
  {
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    const baseline = 5; // 离开底部时最后一条 id
    check("刚离开底部无新报文 → 0", countUnseenMessages(state().messages, baseline) === 0);
    state().ingestBatch(batch(6, 2)); // 3..7
    check(
      "新到 6,7 → unseen = 2",
      countUnseenMessages(state().messages, baseline) === 2,
      countUnseenMessages(state().messages, baseline),
    );
    state().ingestBatch(batch(8, 20)); // 3..27 → 裁为 23..27
    const s = state();
    check(
      "溢出后保留最新 5 条 23..27",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([23, 24, 25, 26, 27]),
      idsOf(s.messages),
    );
    check(
      "全部保留行都新于基线 → unseen 封顶为可见 5 条（≤ limit，不为 0）",
      countUnseenMessages(s.messages, baseline) === 5,
      countUnseenMessages(s.messages, baseline),
    );
    check(
      "基线仍在窗口内时只计更新行（25 → 26,27 = 2）",
      countUnseenMessages(s.messages, 25) === 2,
      countUnseenMessages(s.messages, 25),
    );
    check(
      "unseen 永远不超过当前可见条数",
      countUnseenMessages(s.messages, -1) === s.messages.length,
    );
  }

  /* ------------------------------------------------------------------ */
  section("11. 暂停时清空 / 删除连接：暂停水位与计数按快照重算");
  {
    // 11a. 清空全部（暂停中）：清空后暂停水位归 0，之后新到事件重新计数
    resetStore(5);
    state().ingestBatch(batch(1, 5));
    useApp.setState({ selectedMessageId: 3, detailOpen: true });
    state().pauseFeed(); // P = 5
    state().ingestBatch(batch(6, 7)); // 6..12 → 暂停计数饱和 5
    check("暂停计数饱和 5", state().pausedCount === 5, state().pausedCount);
    api.clearMessages = async () => null;
    api.getMessages = async () => [];
    const cleared = await state().clearMessages();
    let s = state();
    check(
      "清空全部成功：messages 空、选中清理、仍暂停",
      cleared === true &&
        s.messages.length === 0 &&
        s.selectedMessageId === null &&
        s.detailOpen === false &&
        s.paused === true,
      { n: s.messages.length, sel: s.selectedMessageId, paused: s.paused },
    );
    check(
      "清空全部后暂停水位 / 计数归零",
      s.pausedAtId === 0 && s.pausedCount === 0,
      { at: s.pausedAtId, count: s.pausedCount },
    );
    state().ingestBatch([msg({ id: 13 }), msg({ id: 14 })]);
    s = state();
    check(
      "清空后暂停中新到 2 条 → 只计数不追加",
      s.messages.length === 0 && s.pausedCount === 2,
      { n: s.messages.length, count: s.pausedCount },
    );
    api.getMessages = async () => [msg({ id: 14 }), msg({ id: 13 })];
    await state().resumeFeed();
    s = state();
    check(
      "恢复后补齐清空后的新报文（13,14）",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([13, 14]) &&
        s.paused === false &&
        s.pausedCount === 0,
      idsOf(s.messages),
    );

    // 11b. 清空单个连接（暂停中）：被清连接的新报文从暂停计数中剔除，其他连接保留
    resetStore(3);
    state().ingestBatch([
      msg({ id: 1, connectionId: "c1" }),
      msg({ id: 2, connectionId: "c1" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 4, connectionId: "c2" }),
      msg({ id: 5, connectionId: "c2" }),
      msg({ id: 6, connectionId: "c2" }),
    ]);
    state().pauseFeed(); // P = 6
    state().ingestBatch([
      msg({ id: 7, connectionId: "c1" }),
      msg({ id: 8, connectionId: "c2" }),
      msg({ id: 9, connectionId: "c1" }),
    ]);
    check("清空前暂停计数 = c1 2 + c2 1 = 3", state().pausedCount === 3, state().pausedCount);
    useApp.setState({ connectionFilter: "c1" });
    api.clearMessages = async () => null;
    api.getMessages = async () => [
      msg({ id: 5, connectionId: "c2" }),
      msg({ id: 6, connectionId: "c2" }),
      msg({ id: 8, connectionId: "c2" }),
    ];
    const clearedOne = await state().clearMessages();
    s = state();
    check(
      "清空 c1 后冻结视图只留 c2 旧行 [5,6]",
      clearedOne === true && JSON.stringify(idsOf(s.messages)) === JSON.stringify([5, 6]),
      idsOf(s.messages),
    );
    check("暂停计数重算为剩余可恢复新报文（c2 的 8 → 1）", s.pausedCount === 1, s.pausedCount);
    await state().resumeFeed();
    s = state();
    check(
      "恢复后为 [5,6,8]",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([5, 6, 8]) && s.paused === false,
      idsOf(s.messages),
    );

    // 11c. 暂停中删除连接：删除后按快照重算（只留 c1 的旧行与可恢复新行）
    resetStore(3);
    state().ingestBatch([
      msg({ id: 1, connectionId: "c1" }),
      msg({ id: 2, connectionId: "c1" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 4, connectionId: "c2" }),
      msg({ id: 5, connectionId: "c2" }),
      msg({ id: 6, connectionId: "c2" }),
    ]);
    state().pauseFeed(); // P = 6
    state().ingestBatch([msg({ id: 7, connectionId: "c1" }), msg({ id: 8, connectionId: "c2" })]);
    check("删除前暂停计数 2", state().pausedCount === 2, state().pausedCount);
    api.deleteConnection = async () => null;
    api.getMessages = async () => [
      msg({ id: 2, connectionId: "c1" }),
      msg({ id: 3, connectionId: "c1" }),
      msg({ id: 7, connectionId: "c1" }),
    ];
    const deleted = await state().deleteConnection("c2");
    s = state();
    check(
      "暂停中删除 c2：冻结视图 [2,3]、暂停计数 1（c1 的 7）",
      deleted === true &&
        JSON.stringify(idsOf(s.messages)) === JSON.stringify([2, 3]) &&
        s.pausedCount === 1,
      { ids: idsOf(s.messages), count: s.pausedCount },
    );
    await state().resumeFeed();
    s = state();
    check(
      "恢复后为 [2,3,7]",
      JSON.stringify(idsOf(s.messages)) === JSON.stringify([2, 3, 7]) &&
        s.paused === false &&
        s.pausedCount === 0,
      idsOf(s.messages),
    );
  }

  console.log(
    `\nSUMMARY: ${passed} assertions passed, ${failed} failed (exitCode=${failed === 0 ? 0 : 1})`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("UNEXPECTED ERROR:", error);
  process.exit(1);
});
