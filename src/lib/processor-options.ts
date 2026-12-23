import type { ProcessorKind } from "./types";

/** 处理链处理器选项（单一来源：编辑器、连接表单摘要、报文详情共用）。 */
export const PROCESSOR_OPTIONS: {
  kind: ProcessorKind;
  label: string;
  description: string;
}[] = [
  { kind: "gzip", label: "gzip 解压", description: "解压 gzip 容器格式的数据" },
  { kind: "base64", label: "Base64 解码", description: "兼容标准 / URL-safe 与省略填充" },
  { kind: "hex", label: "HEX 转字节", description: "去掉空白与可选 0x 前缀后转字节" },
];

export function processorLabel(kind: ProcessorKind): string {
  return PROCESSOR_OPTIONS.find((option) => option.kind === kind)?.label ?? kind;
}
