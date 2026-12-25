import type { ProcessorKind } from "./types";
import { t, type MessageKey } from "./i18n";

/** 处理链处理器选项（单一来源：编辑器、连接表单摘要、报文详情共用）。 */
export const PROCESSOR_OPTIONS: {
  kind: ProcessorKind;
  labelKey: MessageKey;
  descriptionKey: MessageKey;
}[] = [
  { kind: "gzip", labelKey: "gzip 解压", descriptionKey: "解压 gzip 容器格式的数据" },
  {
    kind: "base64",
    labelKey: "Base64 解码",
    descriptionKey: "兼容标准 / URL-safe 与省略填充",
  },
  {
    kind: "hex",
    labelKey: "HEX 转字节",
    descriptionKey: "去掉空白与可选 0x 前缀后转字节",
  },
];

export function processorLabel(kind: ProcessorKind): string {
  const option = PROCESSOR_OPTIONS.find((candidate) => candidate.kind === kind);
  return option ? t(option.labelKey) : kind;
}
