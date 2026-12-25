import { base64ToBytes, decodeUtf8, getSourceBytes } from "./payload";
import type { MessageDto, PublishInput, PublishPayloadFormat } from "./types";
import { t } from "./i18n";

/** Matches MAX_PACKET_SIZE on the Rust side (rumqttc max packet size, both ways). */
export const MAX_PUBLISH_PACKET_BYTES = 32 * 1024 * 1024;
/** Leave room for MQTT fixed header, topic field, packet id and properties. */
const PUBLISH_PACKET_OVERHEAD_BYTES = 64;
/** Avoid turning multi-megabyte byte arrays into even larger editor strings. */
const MAX_FORMAT_SWITCH_BYTES = 1024 * 1024;

const ENCODER = new TextEncoder();
const HEX_DIGIT = /^[0-9a-fA-F]$/;
const BASE64_STANDARD = /^[A-Za-z0-9+/]*={0,2}$/;

export type PublishDraft = {
  connectionId: string;
  topic: string;
  payload: string;
  payloadFormat: PublishPayloadFormat;
  qos: 0 | 1 | 2;
  retain: boolean;
};

/** Shared empty draft. Always replace a draft object, never mutate this one. */
export const EMPTY_PUBLISH_DRAFT: PublishDraft = {
  connectionId: "",
  topic: "",
  payload: "",
  payloadFormat: "text",
  qos: 0,
  retain: false,
};

export type ParsedPublishPayload =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: string };

export type FormattedPublishPayload =
  | { ok: true; text: string }
  | { ok: false; error: string };

export type CheckedPublishDraft =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; error: string };

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Lower-case, space-separated HEX used by the payload editor. */
export function bytesToHexText(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    parts.push(bytes[i].toString(16).padStart(2, "0"));
  }
  return parts.join(" ");
}

/**
 * Parse editor text into the exact bytes to publish.
 * Text is UTF-8 encoded as-is (no trimming / newline appending); HEX ignores
 * whitespace; Base64 accepts whitespace and missing trailing `=` padding.
 */
export function parsePublishPayload(
  format: PublishPayloadFormat,
  input: string,
): ParsedPublishPayload {
  if (format === "text") {
    return { ok: true, bytes: ENCODER.encode(input) };
  }

  if (format === "hex") {
    let digits = "";
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i];
      if (/\s/.test(ch)) continue;
      if (!HEX_DIGIT.test(ch)) {
        return {
          ok: false,
          error: t(
            "HEX 第 {position} 个字符「{char}」不是十六进制数字（只允许 0-9、a-f、A-F 和空白）",
            { position: i + 1, char: ch },
          ),
        };
      }
      digits += ch;
    }
    if (digits.length % 2 !== 0) {
      return {
        ok: false,
        error: t("HEX 需要偶数个十六进制数字（当前 {count} 位）", {
          count: digits.length,
        }),
      };
    }
    const bytes = new Uint8Array(digits.length / 2);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(digits.slice(i * 2, i * 2 + 2), 16);
    }
    return { ok: true, bytes };
  }

  const compact = input.replace(/\s+/g, "");
  if (compact.length === 0) return { ok: true, bytes: new Uint8Array(0) };
  if (!BASE64_STANDARD.test(compact) || compact.length % 4 === 1) {
    return {
      ok: false,
      error: t(
        "Base64 格式不合法：只支持标准 Base64（A–Z、a–z、0–9、+、/、= 和空白）",
      ),
    };
  }
  const padded = compact.padEnd(compact.length + ((4 - (compact.length % 4)) % 4), "=");
  const bytes = base64ToBytes(padded);
  if (bytes === null) {
    return { ok: false, error: t("Base64 解码失败，请检查内容是否完整") };
  }
  return { ok: true, bytes };
}

/**
 * Format the same bytes in another editor format. Used by the format switch so
 * switching does not silently change what will be sent.
 */
export function formatPublishPayload(
  format: PublishPayloadFormat,
  bytes: Uint8Array,
): FormattedPublishPayload {
  if (format === "text") {
    const text = decodeUtf8(bytes);
    if (text === null) {
      return {
        ok: false,
        error: t("当前字节不是合法 UTF-8 文本，无法切换为文本格式"),
      };
    }
    return { ok: true, text };
  }
  if (bytes.length > MAX_FORMAT_SWITCH_BYTES) {
    return {
      ok: false,
      error: t(
        "内容较大（{bytes} 字节），已保持当前格式；如需更换格式，请直接粘贴目标格式的文本",
        { bytes: bytes.length },
      ),
    };
  }
  return {
    ok: true,
    text: format === "hex" ? bytesToHexText(bytes) : bytesToBase64(bytes),
  };
}

export type FormattedJsonPayload =
  | { ok: true; text: string }
  | { ok: false; error: string };

/**
 * Pretty-print JSON for the payload editor. This is an explicit formatting
 * action: it changes whitespace in the text (and therefore the bytes sent).
 */
export function prettyPrintJsonPayload(text: string): FormattedJsonPayload {
  if (text.trim() === "") {
    return { ok: false, error: t("Payload 为空，无法格式化 JSON") };
  }
  if (text.length > MAX_FORMAT_SWITCH_BYTES) {
    return {
      ok: false,
      error: t("内容较大（{chars} 字符），暂不格式化为 JSON", { chars: text.length }),
    };
  }
  try {
    const value: unknown = JSON.parse(text);
    const formatted = JSON.stringify(value, null, 2);
    if (typeof formatted !== "string") {
      return { ok: false, error: t("该内容无法格式化为 JSON") };
    }
    return { ok: true, text: formatted };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: t("JSON 解析失败：{detail}", { detail }) };
  }
}

export function validatePublishTopic(topic: string): string | null {
  if (topic.length === 0) return t("Topic 不能为空");
  if (topic.includes("+") || topic.includes("#")) {
    return t("发布 Topic 不能包含通配符「+」或「#」");
  }
  if (topic.includes("\0")) return t("Topic 不能包含空字符（U+0000）");
  const byteLength = ENCODER.encode(topic).length;
  if (byteLength > 65_535) {
    return t("Topic 过长：UTF-8 编码后为 {bytes} 字节，超过 65535 字节上限", {
      bytes: byteLength,
    });
  }
  return null;
}

/** Validate topic + payload and return the decoded bytes once for sending. */
export function checkPublishDraft(draft: PublishDraft): CheckedPublishDraft {
  const topicError = validatePublishTopic(draft.topic);
  if (topicError) return { ok: false, error: topicError };

  const parsed = parsePublishPayload(draft.payloadFormat, draft.payload);
  if (!parsed.ok) {
    return { ok: false, error: t("Payload：{error}", { error: parsed.error }) };
  }

  if (
    ENCODER.encode(draft.topic).length +
      parsed.bytes.length +
      PUBLISH_PACKET_OVERHEAD_BYTES >
    MAX_PUBLISH_PACKET_BYTES
  ) {
    return {
      ok: false,
      error: t("payload 过大：Topic 与 payload 合计超过 32 MiB 报文上限"),
    };
  }
  return { ok: true, bytes: parsed.bytes };
}

/** Build the IPC input from a checked draft. */
export function buildPublishInput(
  draft: PublishDraft,
  bytes: Uint8Array,
): PublishInput {
  return {
    connectionId: draft.connectionId,
    topic: draft.topic,
    payloadBase64: bytesToBase64(bytes),
    qos: draft.qos,
    retain: draft.retain,
  };
}

/**
 * "以此发送" prefill: original payload bytes only (never the processing-chain
 * result). Valid UTF-8 opens as text so it stays editable; other bytes become
 * HEX (or Base64 when very large) to avoid an even bigger editor string.
 */
export function publishDraftFromMessage(message: MessageDto): PublishDraft {
  const bytes = getSourceBytes(message, "original") ?? new Uint8Array(0);
  const text = decodeUtf8(bytes);
  const binaryTooLarge = bytes.length > MAX_FORMAT_SWITCH_BYTES;
  return {
    connectionId: message.connectionId,
    topic: message.topic,
    payload: text ?? (binaryTooLarge ? bytesToBase64(bytes) : bytesToHexText(bytes)),
    payloadFormat: text !== null ? "text" : binaryTooLarge ? "base64" : "hex",
    qos: message.qos,
    // Retain is never inherited from a received message: a prefilled send
    // must opt in explicitly, otherwise it could leave a retained message.
    retain: false,
  };
}
