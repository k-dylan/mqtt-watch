/**
 * 发送报文纯逻辑回归：文本/HEX/Base64 互转、Topic 与大小校验、详情预填和 IPC 入参。
 * 运行：bash src/lib/__tests__/run-store-limit.sh
 */
import {
  MAX_PUBLISH_PACKET_BYTES,
  buildPublishInput,
  bytesToBase64,
  bytesToHexText,
  checkPublishDraft,
  formatPublishPayload,
  parsePublishPayload,
  prettyPrintJsonPayload,
  publishDraftFromMessage,
  validatePublishTopic,
  type PublishDraft,
} from "../publish";
import type { MessageDto } from "../types";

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

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.equals(right);
};

function draft(overrides: Partial<PublishDraft> = {}): PublishDraft {
  return {
    connectionId: "c1",
    topic: "factory/line-1/command",
    payload: "",
    payloadFormat: "text",
    qos: 0,
    retain: false,
    ...overrides,
  };
}

function message(overrides: Partial<MessageDto> = {}): MessageDto {
  return {
    id: 1,
    connectionId: "c1",
    receivedAt: 1,
    topic: "factory/line-1/state",
    qos: 1,
    retain: true,
    payloadBase64: bytesToBase64(encode("原始内容")),
    payloadBytes: 12,
    categoryIds: [],
    processingStatus: "original",
    processedPayloadBase64: null,
    processedPayloadBytes: null,
    processingError: null,
    ...overrides,
  };
}

console.log("\n== 文本 / HEX / Base64 解析 ==");
{
  const text = "你好，MQTT\nline 2 ";
  const textBytes = parsePublishPayload("text", text);
  check(
    "文本按 UTF-8 原样编码，不 trim、不补换行",
    textBytes.ok && sameBytes(textBytes.bytes, encode(text)) && text.endsWith("line 2 "),
  );
  check("空文本是合法的 0 字节 payload", parsePublishPayload("text", "").ok);

  const hex = parsePublishPayload("hex", "68 65 6c\n6C\t6F");
  check(
    "HEX 忽略空白并逐字节解析（大小写均可）",
    hex.ok && sameBytes(hex.bytes, encode("hello")),
  );
  check(
    "HEX 空输入是 0 字节",
    parsePublishPayload("hex", " \n\t").ok &&
      parsePublishPayload("hex", " \n\t").ok === true &&
      (parsePublishPayload("hex", " \n\t") as { ok: true; bytes: Uint8Array }).bytes.length === 0,
  );
  const oddHex = parsePublishPayload("hex", "abc");
  check("HEX 奇数位被拒绝并说明原因", !oddHex.ok && oddHex.error.includes("偶数"));
  const badHex = parsePublishPayload("hex", "0g");
  check("HEX 非十六进制字符被拒绝", !badHex.ok && badHex.error.includes("0g".slice(1)));

  const b64 = parsePublishPayload("base64", " aGVs\nbG8= ");
  check("Base64 忽略空白并解出原始字节", b64.ok && sameBytes(b64.bytes, encode("hello")));
  const b64NoPad = parsePublishPayload("base64", "aGVsbG8");
  check("Base64 可省略末尾填充", b64NoPad.ok && sameBytes(b64NoPad.bytes, encode("hello")));
  const b64Bad = parsePublishPayload("base64", "aGVsbG8!");
  check("Base64 非法字符被拒绝", !b64Bad.ok && b64Bad.error.includes("Base64"));
  const b64BadLen = parsePublishPayload("base64", "abcde");
  check("Base64 非法长度被拒绝", !b64BadLen.ok);

  const binary = new Uint8Array([0x00, 0xff, 0x0a, 0x7b, 0x80]);
  const fromHex = parsePublishPayload("hex", bytesToHexText(binary));
  const fromBase64 = parsePublishPayload("base64", bytesToBase64(binary));
  check(
    "HEX / Base64 往返保留任意二进制字节",
    fromHex.ok &&
      fromBase64.ok &&
      sameBytes(fromHex.bytes, binary) &&
      sameBytes(fromBase64.bytes, binary) &&
      bytesToBase64(binary) === Buffer.from(binary).toString("base64"),
  );
}

console.log("\n== 切换格式不改变将发送的字节 ==");
{
  const text = "hello";
  const parsed = parsePublishPayload("text", text);
  if (parsed.ok) {
    const hex = formatPublishPayload("hex", parsed.bytes);
    const base64 = formatPublishPayload("base64", parsed.bytes);
    const back = hex.ok ? parsePublishPayload("hex", hex.text) : null;
    check(
      "文本 → HEX → 字节仍相同",
      hex.ok && back !== null && back.ok && sameBytes(back.bytes, encode(text)),
    );
    check(
      "文本 → Base64 → 字节仍相同",
      base64.ok &&
        sameBytes((parsePublishPayload("base64", base64.text) as { ok: true; bytes: Uint8Array }).bytes, encode(text)),
    );
  }
  const nonUtf8 = new Uint8Array([0xff, 0xfe]);
  const textResult = formatPublishPayload("text", nonUtf8);
  check("非法 UTF-8 不能切换成文本格式，原字节不受损", !textResult.ok);
  check(
    "非文本字节可格式化成 HEX 再解回",
    (() => {
      const result = formatPublishPayload("hex", nonUtf8);
      if (!result.ok) return false;
      const parsed = parsePublishPayload("hex", result.text);
      return parsed.ok && sameBytes(parsed.bytes, nonUtf8);
    })(),
  );
}

console.log("\n== Topic 与草稿校验 ==");
{
  check("空 Topic 被拒绝", validatePublishTopic("")?.includes("不能为空") === true);
  check(
    "发布 Topic 不允许 + 或 #",
    validatePublishTopic("a/+/b")?.includes("通配符") === true &&
      validatePublishTopic("a/#")?.includes("通配符") === true,
  );
  check("空字符被拒绝", validatePublishTopic("a\0b")?.includes("空字符") === true);
  check("65535 字节以内合法", validatePublishTopic("a".repeat(65_535)) === null);
  check("超过 65535 字节被拒绝", validatePublishTopic("a".repeat(65_536))?.includes("65535") === true);
  check(
    "Topic 长度按 UTF-8 字节数而不是字符数计",
    validatePublishTopic("中".repeat(21_846))?.includes("65535") === true &&
      validatePublishTopic("中".repeat(21_845)) === null,
  );
  check("无通配符的普通 topic 合法", validatePublishTopic("factory/line-1/command") === null);

  const empty = checkPublishDraft(draft());
  check("空 payload 的合法草稿可通过校验", empty.ok && (empty as { ok: true; bytes: Uint8Array }).bytes.length === 0);
  const badTopic = checkPublishDraft(draft({ topic: "a/#" }));
  check("草稿中的通配符 Topic 被拒绝", !badTopic.ok && badTopic.error.includes("通配符"));
  const badPayload = checkPublishDraft(draft({ payloadFormat: "hex", payload: "zz" }));
  check("草稿中的非法 payload 被拒绝", !badPayload.ok && badPayload.error.includes("Payload"));

  const oversized = checkPublishDraft(
    draft({ payload: "a".repeat(MAX_PUBLISH_PACKET_BYTES) }),
  );
  check(
    "Topic + payload 超过 32 MiB 时被拒绝",
    !oversized.ok && oversized.error.includes("32 MiB"),
  );
}

console.log("\n== 详情预填：只取原始字节，不处理、不自动发送 ==");
{
  const processed = bytesToBase64(encode("解码后的内容"));
  const msg = message({ processedPayloadBase64: processed, processedPayloadBytes: 15, processingStatus: "ok" });
  const fromMessage = publishDraftFromMessage(msg);
  check(
    "合法 UTF-8 的原始 payload 用文本格式预填",
    fromMessage.payloadFormat === "text" && fromMessage.payload === "原始内容",
  );
  check(
    "预填沿用 topic / connection / QoS，但 Retain 默认不保留",
    fromMessage.topic === msg.topic &&
      fromMessage.connectionId === msg.connectionId &&
      fromMessage.qos === 1 &&
      fromMessage.retain === false,
  );
  const rawBytes = new Uint8Array([0xff, 0x00, 0x01]);
  const binaryMessage = message({ payloadBase64: bytesToBase64(rawBytes) });
  const binaryDraft = publishDraftFromMessage(binaryMessage);
  check(
    "非 UTF-8 的原始 payload 用 HEX 预填并保留字节",
    binaryDraft.payloadFormat === "hex" &&
      binaryDraft.payload === bytesToHexText(rawBytes) &&
      (parsePublishPayload("hex", binaryDraft.payload) as { ok: true; bytes: Uint8Array }).bytes[0] === 0xff,
  );
  const emptyDraft = publishDraftFromMessage(message({ payloadBase64: "", payloadBytes: 0 }));
  check("空 payload 预填为空白文本", emptyDraft.payload === "" && emptyDraft.payloadFormat === "text");

  const built = buildPublishInput(fromMessage, encode(fromMessage.payload));
  check(
    "IPC 入参使用标准 Base64，并原样携带协议字段",
    built.connectionId === "c1" &&
      built.topic === msg.topic &&
      built.payloadBase64 === bytesToBase64(encode("原始内容")) &&
      built.qos === 1 &&
      built.retain === false,
  );
}

console.log("\n== JSON 格式化 ==");
{
  const raw = '{"device":"line-1","ok":true,"items":[1,null,"x"]}';
  const formatted = prettyPrintJsonPayload(raw);
  check(
    "合法 JSON 按 2 空格缩进换行，语义不变",
    formatted.ok &&
      formatted.text === JSON.stringify(JSON.parse(raw), null, 2) &&
      formatted.text.split("\n").length > 1 &&
      JSON.stringify(JSON.parse(formatted.text)) === JSON.stringify(JSON.parse(raw)),
  );
  const invalid = prettyPrintJsonPayload('{"broken": }');
  check("非法 JSON 返回带解析原因的错误", !invalid.ok && invalid.error.includes("JSON"));
  const empty = prettyPrintJsonPayload("   ");
  check("空内容不能格式化", !empty.ok && empty.error.includes("为空"));
  const scalar = prettyPrintJsonPayload("42");
  check("顶层标量 JSON 也能格式化", scalar.ok && scalar.text === "42");
  const array = prettyPrintJsonPayload("[1,2,3]");
  check("顶层数组多个元素会缩进", array.ok && array.text.includes("\n  1"));
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"}：${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
