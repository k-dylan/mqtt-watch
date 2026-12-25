import type { MessageDto, PayloadSource, PayloadViewKind } from "./types";
import { getLocale, t } from "./i18n";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/** 解码标准 Base64；失败时返回 null。 */
export function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

export type ParsedJson = { value: unknown; pretty: string };

export function parseJsonText(text: string): ParsedJson | null {
  try {
    const value: unknown = JSON.parse(text);
    const pretty = JSON.stringify(value, null, 2);
    if (typeof pretty !== "string") return null;
    return { value, pretty };
  } catch {
    return null;
  }
}

/** 便于表格摘要的十六进制预览（前 max 字节）。 */
export function hexPreview(bytes: Uint8Array, max = 10): string {
  const shown = Array.from(
    bytes.subarray(0, Math.min(bytes.length, max)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join(" ");
  return bytes.length > max ? `${shown} …` : shown;
}

/** 标准十六进制 dump：offset + 16 字节 + ASCII，用于详情 HEX 视图。 */
export function hexDump(
  bytes: Uint8Array,
  limit = 65536,
): { text: string; truncated: boolean } {
  const len = Math.min(bytes.length, limit);
  const lines: string[] = [];
  for (let off = 0; off < len; off += 16) {
    const chunk = bytes.subarray(off, Math.min(off + 16, len));
    const parts: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      parts.push(i < chunk.length ? chunk[i].toString(16).padStart(2, "0") : "  ");
    }
    let ascii = "";
    for (const b of chunk) {
      ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
    }
    lines.push(
      `${off.toString(16).padStart(8, "0")}  ${parts.slice(0, 8).join(" ")}  ${parts
        .slice(8)
        .join(" ")}  |${ascii}|`,
    );
  }
  return { text: lines.join("\n"), truncated: bytes.length > limit };
}

/* ---------- 按报文对象的派生缓存（WeakMap，快照替换后自动回收） ---------- */

type Cache = {
  rawBytes?: Uint8Array;
  processedBytes?: Uint8Array | null;
  rawText?: string | null;
  processedText?: string | null;
  searchText?: string;
  summary?: string;
  summaryLocale?: string;
  views?: Partial<Record<PayloadSource, PayloadView>>;
};

const caches = new WeakMap<MessageDto, Cache>();

function cacheOf(msg: MessageDto): Cache {
  let cache = caches.get(msg);
  if (!cache) {
    cache = {};
    caches.set(msg, cache);
  }
  return cache;
}

export function hasProcessedPayload(msg: MessageDto): boolean {
  return msg.processingStatus === "ok" && msg.processedPayloadBase64 != null;
}

export function getSourceBytes(
  msg: MessageDto,
  source: PayloadSource,
): Uint8Array | null {
  const cache = cacheOf(msg);
  if (source === "original") {
    if (cache.rawBytes === undefined) {
      cache.rawBytes = base64ToBytes(msg.payloadBase64) ?? new Uint8Array(0);
    }
    return cache.rawBytes;
  }
  if (!hasProcessedPayload(msg)) return null;
  if (cache.processedBytes === undefined) {
    cache.processedBytes =
      base64ToBytes(msg.processedPayloadBase64 ?? "") ?? new Uint8Array(0);
  }
  return cache.processedBytes;
}

/** 来源对应的 UTF-8 文本；非合法 UTF-8（或 processed 不可用）时返回 null。 */
export function getSourceText(
  msg: MessageDto,
  source: PayloadSource,
): string | null {
  const cache = cacheOf(msg);
  if (source === "original") {
    if (cache.rawText === undefined) {
      cache.rawText = decodeUtf8(getSourceBytes(msg, "original") ?? new Uint8Array(0));
    }
    return cache.rawText;
  }
  if (!hasProcessedPayload(msg)) return null;
  if (cache.processedText === undefined) {
    cache.processedText = decodeUtf8(getSourceBytes(msg, "processed") ?? new Uint8Array(0));
  }
  return cache.processedText;
}

export function getDisplaySource(msg: MessageDto): PayloadSource {
  return msg.processingStatus === "ok" ? "processed" : "original";
}

/**
 * 关键字搜索文本：topic + 当前可读 payload（小写化）。
 * 处理成功用处理结果；结果不可读或未处理时回退原始可读文本；都不可读只匹配 topic。
 */
export function getSearchText(msg: MessageDto): string {
  const cache = cacheOf(msg);
  if (cache.searchText === undefined) {
    let readable: string | null = null;
    if (msg.processingStatus === "ok") readable = getSourceText(msg, "processed");
    if (readable === null) readable = getSourceText(msg, "original");
    cache.searchText = `${msg.topic}\n${readable ?? ""}`.toLowerCase();
  }
  return cache.searchText;
}

/** 报文表单行摘要：显示来源的可读文本；不可读时给十六进制预览。 */
export function getMessageSummary(msg: MessageDto): string {
  const cache = cacheOf(msg);
  const locale = getLocale();
  if (cache.summary === undefined || cache.summaryLocale !== locale) {
    cache.summaryLocale = locale;
    const source = getDisplaySource(msg);
    const text = getSourceText(msg, source);
    if (text !== null) {
      const collapsed = text.replace(/\s+/g, " ").trim();
      if (collapsed.length > 0) {
        cache.summary = collapsed;
      } else {
        cache.summary = text.length === 0 ? t("(空 payload)") : t("(空白文本)");
      }
    } else {
      const bytes = getSourceBytes(msg, source) ?? new Uint8Array(0);
      cache.summary = `HEX ${bytes.length} B · ${hexPreview(bytes)}`;
    }
  }
  return cache.summary;
}

export type PayloadView = {
  source: PayloadSource;
  bytes: Uint8Array;
  byteLength: number;
  text: string | null;
  json: ParsedJson | null;
  /** 完整（超过 64KB 时截断展示）的 HEX dump 文本 */
  hex: string;
  hexTruncated: boolean;
  defaultView: PayloadViewKind;
};

/** 详情视图所需的完整 payload 视图（按来源缓存）。 */
export function getPayloadView(
  msg: MessageDto,
  source: PayloadSource,
): PayloadView | null {
  if (source === "processed" && !hasProcessedPayload(msg)) return null;
  const cache = cacheOf(msg);
  cache.views ??= {};
  const cached = cache.views[source];
  if (cached) return cached;

  const bytes = getSourceBytes(msg, source) ?? new Uint8Array(0);
  const text = getSourceText(msg, source);
  const json = text !== null ? parseJsonText(text) : null;
  const dump = hexDump(bytes);
  const defaultView: PayloadViewKind = json ? "json" : text !== null ? "text" : "hex";
  const view: PayloadView = {
    source,
    bytes,
    byteLength: bytes.length,
    text,
    json,
    hex: dump.text,
    hexTruncated: dump.truncated,
    defaultView,
  };
  cache.views[source] = view;
  return view;
}
