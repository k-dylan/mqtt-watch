/**
 * 快照同步竞态 / 在飞事件合并回归测试（真实 store + deferred Promise mock，Node 下运行）。
 *
 * 运行：bash src/lib/__tests__/run-store-limit.sh（会跑 __tests__ 下全部 *.test.ts）
 *
 * 覆盖：
 * - Probe1：暂停中 resume 在飞时后台 refresh 到来 → resume 不被顶掉，最终 paused=false 且拿到最新快照；
 * - 先 refresh 后 resume：refresh 先按暂停态应用，再 resume 成功清暂停；
 * - Probe2：refresh 先、resume 后，resume 失败 → paused 保持、syncing/resuming 清理、不卡死；
 * - resume 失败后排队 refresh 继续执行（按暂停态应用）；
 * - 排队中的 background refresh 合并为一次（结果共享）；
 * - 挂起快照期间 1200 批事件不丢 id（原 eventLog 400 批截断）；含快照重叠 id 去重；暂停态同理；
 * - refresh / initial 失败时标志与 messagesError/messagesStatus 正确，随后成功可恢复；
 * - resume 失败后再次恢复可成功（resuming 未卡死）。
 */
import { api } from "../ipc";
import { useApp } from "../store";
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

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sleep = (ms = 8) => new Promise((resolve) => setTimeout(resolve, ms));
/** 让排队的 Promise / 微任务与 setTimeout 都推进几轮。 */
async function flush(rounds = 3): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await sleep(8);
}

const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64");
const state = () => useApp.getState();
const ids = (): number[] => state().messages.map((m) => m.id);

function msg(id: number, connectionId = "c1"): MessageDto {
  return {
    id,
    connectionId,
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
  };
}

function resetStore(limit = 1000): void {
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

/** 每次 api.getMessages 调用返回一个可手动 resolve/reject 的 Promise，并记录调用顺序。 */
function stubGetMessages(): Deferred<MessageDto[]>[] {
  const calls: Deferred<MessageDto[]>[] = [];
  api.getMessages = () => {
    const call = deferred<MessageDto[]>();
    calls.push(call);
    return call.promise;
  };
  return calls;
}

async function main(): Promise<void> {
  /* ------------------------------------------------------------------ */
  section("1. 竞态 Probe1：resume 在飞 → 后台 refresh 到来，resume 不被顶掉");
  {
    resetStore();
    useApp.setState({ messages: [msg(1), msg(2)] });
    state().pauseFeed();
    const calls = stubGetMessages();

    const resumeP = state().resumeFeed();
    await flush();
    check(
      "resume 在飞：paused=true, resuming=true, syncing=false, 仅 1 次请求",
      state().paused === true &&
        state().resuming === true &&
        state().syncing === false &&
        calls.length === 1,
      { paused: state().paused, resuming: state().resuming, syncing: state().syncing, calls: calls.length },
    );

    const refreshP = state().refreshMessages("background");
    await flush();
    check(
      "后台 refresh 排队（不并发）：calls 仍 1，syncing=true",
      calls.length === 1 && state().syncing === true && state().resuming === true,
      { calls: calls.length, syncing: state().syncing, resuming: state().resuming },
    );

    calls[0].resolve([msg(1), msg(2)]);
    await flush();
    check(
      "resume 先完成：paused=false, resuming=false；排队的 bg 才发起（calls=2, syncing=true）",
      state().paused === false &&
        state().resuming === false &&
        state().syncing === true &&
        calls.length === 2,
      { paused: state().paused, resuming: state().resuming, syncing: state().syncing, calls: calls.length },
    );
    check("resume 快照已应用：[1,2]", JSON.stringify(ids()) === JSON.stringify([1, 2]), ids());

    calls[1].resolve([msg(1), msg(2), msg(3)]);
    const results = await Promise.all([resumeP, refreshP]);
    await flush();
    check(
      "Probe1 最终：paused=false, resuming=false, syncing=false, ids=[1,2,3]",
      state().paused === false &&
        state().resuming === false &&
        state().syncing === false &&
        JSON.stringify(ids()) === JSON.stringify([1, 2, 3]),
      {
        paused: state().paused,
        resuming: state().resuming,
        syncing: state().syncing,
        ids: ids(),
      },
    );
    check("refresh 任务结果 ok（resumeFeed 返回 void）", results[1] === "ok", results);
  }

  /* ------------------------------------------------------------------ */
  section("2. 先 refresh 后 resume：refresh 按暂停态应用，resume 随后成功清暂停");
  {
    resetStore();
    useApp.setState({ messages: [msg(1), msg(2)] });
    state().pauseFeed();
    const calls = stubGetMessages();

    const bgP = state().refreshMessages("background");
    await flush();
    check("bg refresh 在飞：syncing=true", state().syncing === true && calls.length === 1);

    const resumeP = state().resumeFeed();
    await flush();
    check(
      "resume 排队：resuming=true，calls 仍 1",
      state().resuming === true && calls.length === 1,
      { resuming: state().resuming, calls: calls.length },
    );

    calls[0].resolve([msg(1), msg(2)]);
    await flush();
    check(
      "refresh 先完成（暂停中）：paused=true，resume 才发起（calls=2），syncing=false, resuming=true",
      state().paused === true &&
        state().resuming === true &&
        state().syncing === false &&
        calls.length === 2,
      { paused: state().paused, resuming: state().resuming, syncing: state().syncing, calls: calls.length },
    );

    calls[1].resolve([msg(1), msg(2), msg(3)]);
    const results = await Promise.all([bgP, resumeP]);
    await flush();
    check(
      "最终：paused=false, resuming=false, syncing=false, ids=[1,2,3]",
      state().paused === false &&
        state().resuming === false &&
        state().syncing === false &&
        JSON.stringify(ids()) === JSON.stringify([1, 2, 3]),
      { paused: state().paused, ids: ids() },
    );
    check("结果：refresh=ok（resumeFeed 返回 void）", results[0] === "ok", results);
  }

  /* ------------------------------------------------------------------ */
  section("3. 竞态 Probe2：refresh 先、resume 后，resume 失败 → 标志清理、保持暂停、可再次恢复");
  {
    resetStore();
    useApp.setState({ messages: [msg(1), msg(2)] });
    state().pauseFeed();
    const calls = stubGetMessages();

    const bgP = state().refreshMessages("background");
    await flush();
    check("bg refresh 在飞：syncing=true", state().syncing === true && calls.length === 1);

    const resumeP = state().resumeFeed();
    await flush();
    check(
      "resume 排队：resuming=true, calls 仍 1",
      state().resuming === true && calls.length === 1,
      { resuming: state().resuming, calls: calls.length },
    );

    calls[0].resolve([msg(1), msg(2)]);
    await flush();
    check(
      "bg 完成并按暂停态应用后 resume 才请求（calls=2）：paused=true, resuming=true, syncing=false",
      state().paused === true &&
        state().resuming === true &&
        state().syncing === false &&
        calls.length === 2,
      { paused: state().paused, resuming: state().resuming, syncing: state().syncing, calls: calls.length },
    );

    calls[1].reject(new Error("ipc get_messages failed"));
    const results = await Promise.all([bgP, resumeP]);
    await flush();
    check(
      "Probe2 最终：paused=true, resuming=false, syncing=false, messagesError=null",
      state().paused === true &&
        state().resuming === false &&
        state().syncing === false &&
        state().messagesError === null,
      {
        paused: state().paused,
        resuming: state().resuming,
        syncing: state().syncing,
        messagesError: state().messagesError,
      },
    );
    check(
      "结果：refresh=ok（resume 失败已提示）；快照 [1,2] 仍在",
      results[0] === "ok" && JSON.stringify(ids()) === JSON.stringify([1, 2]),
      { results, ids: ids() },
    );

    // 失败后 resuming 未卡死：再点一次恢复应成功
    api.getMessages = async () => [msg(1), msg(2), msg(3)];
    await state().resumeFeed();
    await flush();
    check(
      "失败后再次 resume 成功：paused=false, resuming=false, syncing=false, ids=[1,2,3]",
      state().paused === false &&
        state().resuming === false &&
        state().syncing === false &&
        JSON.stringify(ids()) === JSON.stringify([1, 2, 3]),
      { paused: state().paused, ids: ids() },
    );
  }

  /* ------------------------------------------------------------------ */
  section("4. resume 失败 + 排队的 refresh → 队列继续按暂停态应用，不永久 syncing");
  {
    resetStore();
    useApp.setState({ messages: [msg(1), msg(2)] });
    state().pauseFeed();
    const calls = stubGetMessages();

    const resumeP = state().resumeFeed();
    await flush();
    const bgP = state().refreshMessages("background");
    await flush();
    check("resume 在飞 + bg 排队：calls 仍 1", calls.length === 1);

    calls[0].reject(new Error("resume failed"));
    await flush();
    check(
      "resume 失败后：仍暂停、resuming=false；排队 bg 接着在飞（calls=2, syncing=true）",
      state().paused === true &&
        state().resuming === false &&
        state().syncing === true &&
        calls.length === 2,
      { paused: state().paused, resuming: state().resuming, syncing: state().syncing, calls: calls.length },
    );

    calls[1].resolve([msg(1), msg(2), msg(3)]);
    const results = await Promise.all([resumeP, bgP]);
    await flush();
    check(
      "bg 按暂停态应用：冻结 [1,2]、pausedCount=1（新报文 3）",
      state().paused === true &&
        JSON.stringify(ids()) === JSON.stringify([1, 2]) &&
        state().pausedCount === 1,
      { paused: state().paused, ids: ids(), pausedCount: state().pausedCount },
    );
    check(
      "最终：syncing=false, resuming=false；排队的 refresh 仍返回 ok",
      state().syncing === false && state().resuming === false && results[1] === "ok",
      { syncing: state().syncing, resuming: state().resuming, results },
    );
  }

  /* ------------------------------------------------------------------ */
  section("5. 挂起快照期间 1200 批事件不丢 id（原 eventLog 400 批截断）");
  {
    resetStore(20000);
    const calls = stubGetMessages();
    const refreshP = state().refreshMessages("background");
    await flush();

    const total = 1200;
    for (let id = 1; id <= total; id += 1) state().ingestBatch([msg(id)]);
    check("挂起期间 1200 批事件已进入 store（1200 条）", state().messages.length === total, state().messages.length);

    // 快照含 3 个与事件重叠的 id：合并后应去重且仍为 1200 条。
    calls[0].resolve([msg(600), msg(601), msg(602)]);
    const result = await refreshP;
    await flush();

    const got = ids();
    check(
      "合并后 1200 条不丢 id（first=1, last=1200, 去重后 1200）",
      result === "ok" &&
        got.length === total &&
        got[0] === 1 &&
        got[got.length - 1] === 1200 &&
        new Set(got).size === total,
      { result, count: got.length, first: got[0], last: got[got.length - 1] },
    );
    check(
      "与快照重叠的 600..602 不重复",
      got.filter((id) => id >= 600 && id <= 602).length === 3,
    );
    check("结算后 syncing=false, resuming=false", state().syncing === false && state().resuming === false);
  }

  /* ------------------------------------------------------------------ */
  section("6. 暂停 + 挂起快照 + 1200 批事件：合并后按上限裁剪、冻结、计满");
  {
    resetStore(1000);
    state().ingestBatch([msg(1), msg(2)]);
    state().pauseFeed(); // P = 2
    const calls = stubGetMessages();
    const refreshP = state().refreshMessages("background");
    await flush();

    for (let id = 3; id <= 1202; id += 1) state().ingestBatch([msg(id)]); // 1200 批
    check(
      "暂停中 1200 批：只计数不追加，pausedCount 饱和 1000",
      state().pausedCount === 1000 && state().messages.length === 2,
      { pausedCount: state().pausedCount, n: state().messages.length },
    );

    calls[0].resolve([]);
    await refreshP;
    await flush();
    check(
      "合并后裁剪为最新 1000（203..1202），冻结 ≤2 为空，pausedCount=1000",
      state().paused === true &&
        state().messages.length === 0 &&
        state().pausedCount === 1000,
      { paused: state().paused, n: state().messages.length, pausedCount: state().pausedCount },
    );

    api.getMessages = async () => Array.from({ length: 1000 }, (_, index) => msg(203 + index));
    await state().resumeFeed();
    await flush();
    check(
      "恢复后 1000 条（203..1202）、暂停清零、标志清理",
      state().paused === false &&
        state().pausedCount === 0 &&
        state().resuming === false &&
        state().syncing === false &&
        state().messages.length === 1000 &&
        ids()[0] === 203 &&
        ids()[999] === 1202,
      { paused: state().paused, n: state().messages.length, first: ids()[0], last: ids()[ids().length - 1] },
    );
  }

  /* ------------------------------------------------------------------ */
  section("7. 排队中的 background refresh 合并为一次（结果共享）");
  {
    resetStore();
    const calls = stubGetMessages();
    const p1 = state().refreshMessages("background");
    await flush();
    const p2 = state().refreshMessages("background");
    const p3 = state().refreshMessages("background");
    await flush();
    check("p2/p3 排队合并：calls 仍 1", calls.length === 1, calls.length);

    calls[0].resolve([msg(1)]);
    await flush();
    check("p1 完成后合并任务只发 1 次新请求（calls=2）", calls.length === 2, calls.length);

    calls[1].resolve([msg(1), msg(2)]);
    const results = await Promise.all([p1, p2, p3]);
    await flush();
    check(
      "三次 refresh 都 ok，最终 [1,2]",
      results.every((r) => r === "ok") && JSON.stringify(ids()) === JSON.stringify([1, 2]),
      { results, ids: ids() },
    );
  }

  /* ------------------------------------------------------------------ */
  section("8. 失败语义与标志清理：background refresh 失败 / initial 失败 / 重试成功");
  {
    resetStore();
    useApp.setState({ messages: [msg(1)] });
    const calls = stubGetMessages();
    const p = state().refreshMessages("background");
    await flush();
    check("background refresh 在飞：syncing=true", state().syncing === true);

    calls[0].reject(new Error("boom"));
    const result = await p;
    await flush();
    check(
      "bg refresh 失败：结果 error，syncing=false，messagesError='boom'，messagesStatus 仍 ready",
      result === "error" &&
        state().syncing === false &&
        state().resuming === false &&
        state().messagesError === "boom" &&
        state().messagesStatus === "ready",
      {
        result,
        syncing: state().syncing,
        messagesError: state().messagesError,
        messagesStatus: state().messagesStatus,
      },
    );
    check("失败不清空已有报文与选中", JSON.stringify(ids()) === JSON.stringify([1]));

    api.getMessages = async () => [msg(1), msg(2)];
    await state().refreshMessages("background");
    await flush();
    check(
      "随后成功 refresh 清除 messagesError 并更新 [1,2]",
      state().messagesError === null && JSON.stringify(ids()) === JSON.stringify([1, 2]),
      { messagesError: state().messagesError, ids: ids() },
    );

    // initial 失败 → messagesStatus error；重试成功 → ready
    resetStore();
    const initCalls = stubGetMessages();
    const initP = state().refreshMessages("initial");
    check("initial 立即进入 loading", state().messagesStatus === "loading");
    await flush();
    initCalls[0].reject(new Error("boot snapshot failed"));
    const initResult = await initP;
    await flush();
    check(
      "initial 失败：messagesStatus=error, messagesError 写入, syncing/resuming 均 false",
      initResult === "error" &&
        state().messagesStatus === "error" &&
        state().messagesError === "boot snapshot failed" &&
        state().syncing === false &&
        state().resuming === false,
      { result: initResult, status: state().messagesStatus, error: state().messagesError },
    );

    const retryP = state().refreshMessages("initial");
    await flush();
    initCalls[1].resolve([msg(1)]);
    const retryResult = await retryP;
    await flush();
    check(
      "重试成功：messagesStatus=ready、messagesError=null、[1]",
      retryResult === "ok" &&
        state().messagesStatus === "ready" &&
        state().messagesError === null &&
        JSON.stringify(ids()) === JSON.stringify([1]),
      { result: retryResult, status: state().messagesStatus, ids: ids() },
    );
  }

  console.log(`\nSUMMARY: ${passed} assertions passed, ${failed} failed (exitCode=${failed === 0 ? 0 : 1})`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("UNEXPECTED ERROR:", error);
  process.exit(1);
});
