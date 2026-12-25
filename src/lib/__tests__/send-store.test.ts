/**
 * 发送面板的 store 行为回归（Node 下运行，不依赖 Tauri 或浏览器）。
 * 覆盖：默认目标服务选择、详情只预填不发送、IPC 入参、成功/失败状态、格式切换与防重复。
 */
import { api } from "../ipc";
import { bytesToBase64 } from "../publish";
import { useApp } from "../store";
import type {
  ConnectionRecord,
  ConnectionRuntime,
  MessageDto,
  PublishInput,
} from "../types";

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

function connection(id: string, name: string): ConnectionRecord {
  return {
    id,
    name,
    host: "127.0.0.1",
    port: 1883,
    tls: false,
    mqttVersion: "3.1.1",
    clientId: `client-${id}`,
    username: "",
    keepAliveSecs: 60,
    cleanSession: true,
    autoReconnect: true,
    subscriptions: [],
    processingChain: [],
    hasPassword: false,
  };
}

function runtime(status: ConnectionRuntime["status"]): ConnectionRuntime {
  return { status, error: null, retryInMs: null };
}

function msg(overrides: Partial<MessageDto> = {}): MessageDto {
  return {
    id: 7,
    connectionId: "c1",
    receivedAt: 1_700_000_000_000,
    topic: "factory/line-1/state",
    qos: 1,
    retain: true,
    payloadBase64: bytesToBase64(new TextEncoder().encode('{"ok":true}')),
    payloadBytes: 11,
    categoryIds: [],
    processingStatus: "original",
    processedPayloadBase64: null,
    processedPayloadBytes: null,
    processingError: null,
    ...overrides,
  };
}

const state = () => useApp.getState();

function installState(overrides: {
  connectionFilter?: string | null;
  draftConnectionId?: string;
  runtimes?: Record<string, ConnectionRuntime>;
  sending?: boolean;
} = {}): void {
  useApp.setState({
    connections: [connection("c1", "本地"), connection("c2", "产线")],
    runtimes: overrides.runtimes ?? { c1: runtime("connected"), c2: runtime("connected") },
    connectionFilter: overrides.connectionFilter ?? null,
    sendDraft: {
      connectionId: overrides.draftConnectionId ?? "",
      topic: "",
      payload: "",
      payloadFormat: "text",
      qos: 0,
      retain: false,
    },
    sendPanelOpen: false,
    sendingPublish: overrides.sending ?? false,
    sendResult: null,
    detailOpen: false,
    selectedMessageId: null,
  });
}

async function main(): Promise<void> {
  console.log("\n== 默认目标服务：当前筛选优先，其次保留有效选择，最后第一个已连接服务 ==");
  {
    installState({ connectionFilter: "c2", draftConnectionId: "c1" });
    state().setSendPanelOpen(true);
    check("当前筛选服务已连接 → 默认切到该服务", state().sendDraft.connectionId === "c2");

    installState({ connectionFilter: null, draftConnectionId: "c2" });
    state().setSendPanelOpen(true);
    check("没有筛选时，保留仍然有效的已选服务", state().sendDraft.connectionId === "c2");

    installState({
      connectionFilter: "c1",
      draftConnectionId: "c2",
      runtimes: { c1: runtime("disconnected"), c2: runtime("connected") },
    });
    state().setSendPanelOpen(true);
    check("筛选服务未连接时，保留可用的已选服务", state().sendDraft.connectionId === "c2");

    installState({
      connectionFilter: "c1",
      draftConnectionId: "",
      runtimes: { c1: runtime("disconnected"), c2: runtime("connected") },
    });
    state().setSendPanelOpen(true);
    check("未选服务时回退到第一个已连接服务", state().sendDraft.connectionId === "c2");

    installState({
      runtimes: { c1: runtime("disconnected"), c2: runtime("reconnecting") },
      sending: false,
    });
    state().setSendPanelOpen(true);
    check("没有已连接服务时，不伪造目标", state().sendDraft.connectionId === "");
  }

  console.log("\n== 详情「以此发送」只预填，不调用 API ==");
  {
    installState();
    let publishCalls = 0;
    api.publishMessage = async () => {
      publishCalls += 1;
      return null;
    };
    const originalBytes = new Uint8Array([0xff, 0x00, 0x01]);
    const data = msg({
      payloadBase64: bytesToBase64(originalBytes),
      payloadBytes: originalBytes.length,
      processingStatus: "ok",
      processedPayloadBase64: bytesToBase64(new TextEncoder().encode("processed")),
      processedPayloadBytes: 9,
      processingError: null,
    });
    state().prefillSendDraftFromMessage(data);
    const s = state();
    check("面板打开、详情关闭", s.sendPanelOpen === true && s.detailOpen === false);
    check(
      "预填连接 / topic / 原始字节 / QoS，Retain 默认不保留",
      s.sendDraft.connectionId === "c1" &&
        s.sendDraft.topic === data.topic &&
        s.sendDraft.qos === 1 &&
        s.sendDraft.retain === false &&
        s.sendDraft.payloadFormat === "hex" &&
        s.sendDraft.payload === "ff 00 01",
    );
    check("预填使用原始 payload，不用处理链结果", !s.sendDraft.payload.includes("processed"));
    check("点击「以此发送」后未调用发布 API", publishCalls === 0 && s.sendingPublish === false);
    check("预填不产生成功/失败结果", s.sendResult === null);

    const compactJson = '{"device":"line-1","items":[1,2],"ok":true}';
    const jsonMessage = msg({
      payloadBase64: bytesToBase64(new TextEncoder().encode(compactJson)),
      payloadBytes: new TextEncoder().encode(compactJson).length,
      processingStatus: "original",
      processedPayloadBase64: null,
      processedPayloadBytes: null,
    });
    state().prefillSendDraftFromMessage(jsonMessage);
    check(
      "预填合法 JSON 自动按 2 空格缩进",
      state().sendDraft.payloadFormat === "text" &&
        state().sendDraft.payload === JSON.stringify(JSON.parse(compactJson), null, 2) &&
        state().sendDraft.retain === false,
    );
  }

  console.log("\n== 手动发送：调用一次 API，保留草稿，显示已提交 / 失败 ==");
  {
    installState();
    state().updateSendDraft({
      connectionId: "c1",
      topic: "factory/ui-check/state",
      payload: "héllo",
      payloadFormat: "text",
      qos: 1,
      retain: true,
    });
    const calls: PublishInput[] = [];
    api.publishMessage = async (input) => {
      calls.push(input);
      return null;
    };
    await state().sendPublishDraft();
    const s = state();
    check("仅调用一次 publishMessage", calls.length === 1);
    check(
      "入参为连接 / topic / 标准 Base64(UTF-8) / QoS / retain",
      calls[0]?.connectionId === "c1" &&
        calls[0]?.topic === "factory/ui-check/state" &&
        calls[0]?.payloadBase64 === bytesToBase64(new TextEncoder().encode("héllo")) &&
        calls[0]?.qos === 1 &&
        calls[0]?.retain === true,
    );
    check(
      "成功后发送中标志释放、结果显示已提交、草稿保留",
      s.sendingPublish === false &&
        s.sendResult?.kind === "success" &&
        s.sendResult.message.includes("本地") &&
        s.sendDraft.payload === "héllo",
    );
    check("成功后仍可修改：编辑草稿会清除上一条结果", (() => {
      s.updateSendDraft({ payload: "changed" });
      return state().sendResult === null;
    })());

    api.publishMessage = async () => {
      throw new Error("服务「本地」当前未连接，报文未发送。请先连接后再试。");
    };
    await state().sendPublishDraft();
    const rejectedResult = state().sendResult;
    check(
      "后端错误原样进入 sendResult，草稿仍在",
      rejectedResult?.kind === "error" &&
        rejectedResult.message.includes("未连接") &&
        state().sendDraft.payload === "changed" &&
        state().sendingPublish === false,
    );

    let invalidCalls = 0;
    api.publishMessage = async () => {
      invalidCalls += 1;
      return null;
    };
    state().updateSendDraft({ topic: "a/#" });
    await state().sendPublishDraft();
    const invalidResult = state().sendResult;
    check(
      "非法 Topic 在前端被拦下，不调用 API",
      invalidCalls === 0 && invalidResult?.kind === "error" && invalidResult.message.includes("通配符"),
    );

    installState({ sending: true });
    api.publishMessage = async () => {
      invalidCalls += 1;
      return null;
    };
    await state().sendPublishDraft();
    check("发送中再次触发不会重复发布", invalidCalls === 0);
  }

  console.log("\n== 格式切换按同一字节转换；非法输入切换时仅改变解读方式 ==");
  {
    installState();
    state().updateSendDraft({ connectionId: "c1", topic: "a/b", payload: "Hi", payloadFormat: "text" });
    state().setSendPayloadFormat("hex");
    check("文本 → HEX 内容为同一字节", state().sendDraft.payload === "48 69" && state().sendDraft.payloadFormat === "hex");
    state().setSendPayloadFormat("base64");
    check("HEX → Base64 内容为同一字节", state().sendDraft.payload === "SGk=" && state().sendDraft.payloadFormat === "base64");
    state().setSendPayloadFormat("text");
    check("Base64 → 文本回到原文", state().sendDraft.payload === "Hi" && state().sendDraft.payloadFormat === "text");

    const compactJson = '{"a":1,"items":[2,3]}';
    state().updateSendDraft({
      payload: bytesToBase64(new TextEncoder().encode(compactJson)),
      payloadFormat: "base64",
    });
    state().setSendPayloadFormat("text");
    check(
      "Base64 → 文本时合法 JSON 自动缩进",
      state().sendDraft.payloadFormat === "text" &&
        state().sendDraft.payload === JSON.stringify(JSON.parse(compactJson), null, 2),
    );

    state().updateSendDraft({ payload: "zz", payloadFormat: "hex" });
    state().setSendPayloadFormat("text");
    check("HEX 不合法时切换只改用文本解读，不清空内容", state().sendDraft.payload === "zz" && state().sendDraft.payloadFormat === "text");
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}：${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error("UNEXPECTED ERROR:", error);
  process.exit(1);
});
