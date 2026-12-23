import type {
  ConnectionInput,
  ConnectionRecord,
  MqttVersion,
  ProcessorKind,
  ProcessorStep,
  Subscription,
} from "@/lib/types";
import { generateClientId, generateId } from "@/lib/utils";
import { validateTopicFilter } from "@/lib/topic-filter";

export type SubscriptionRow = { key: string; filter: string; qos: 0 | 1 | 2 };

export type ConnectionFormValues = {
  name: string;
  host: string;
  port: string;
  tls: boolean;
  mqttVersion: MqttVersion;
  clientId: string;
  username: string;
  password: string;
  clearPassword: boolean;
  keepAliveSecs: string;
  cleanSession: boolean;
  autoReconnect: boolean;
  subscriptions: SubscriptionRow[];
  processingChain: ProcessorStep[];
};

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
  return PROCESSOR_OPTIONS.find((o) => o.kind === kind)?.label ?? kind;
}

/** 新建服务的默认表单值。 */
export function createEmptyConnectionForm(): ConnectionFormValues {
  return {
    name: "",
    host: "",
    port: "1883",
    tls: false,
    mqttVersion: "3.1.1",
    clientId: generateClientId(),
    username: "",
    password: "",
    clearPassword: false,
    keepAliveSecs: "60",
    cleanSession: true,
    autoReconnect: true,
    subscriptions: [{ key: generateId("sub"), filter: "", qos: 0 }],
    processingChain: [],
  };
}

export function connectionToForm(record: ConnectionRecord): ConnectionFormValues {
  return {
    name: record.name,
    host: record.host,
    port: String(record.port),
    tls: record.tls,
    mqttVersion: record.mqttVersion,
    clientId: record.clientId,
    username: record.username,
    password: "",
    clearPassword: false,
    keepAliveSecs: String(record.keepAliveSecs),
    cleanSession: record.cleanSession,
    autoReconnect: record.autoReconnect,
    subscriptions:
      record.subscriptions.length > 0
        ? record.subscriptions.map((s) => ({
            key: generateId("sub"),
            filter: s.filter,
            qos: s.qos,
          }))
        : [{ key: generateId("sub"), filter: "", qos: 0 }],
    processingChain: record.processingChain.map((step) => ({ ...step })),
  };
}

/**
 * TLS 开关与默认端口联动：
 * 端口为空或仍为默认端口（1883 / 8883）时切换为对应默认端口；自定义端口保持不动。
 */
export function tlsPortAfterToggle(currentPort: string, tls: boolean): string {
  const port = currentPort.trim();
  if (port === "" || port === "1883" || port === "8883") {
    return tls ? "8883" : "1883";
  }
  return currentPort;
}

/** 连接参数字段校验（名称始终校验；连接参数仅在未锁定时校验）。 */
export function validateConnectionFields(
  form: ConnectionFormValues,
  locked: boolean,
): Record<string, string> {
  const errors: Record<string, string> = {};
  if (form.name.trim().length === 0) errors.name = "请输入服务名称";
  if (locked) return errors;

  const host = form.host.trim();
  if (host.length === 0) errors.host = "请输入 broker 地址（host）";
  else if (/\s/.test(host)) errors.host = "host 不能包含空白字符";

  const portRaw = form.port.trim();
  if (!/^\d+$/.test(portRaw)) {
    errors.port = "端口需为 1–65535 的整数";
  } else {
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.port = "端口需为 1–65535 的整数";
    }
  }

  if (form.clientId.trim().length === 0) errors.clientId = "请输入 Client ID";

  const keepAliveRaw = form.keepAliveSecs.trim();
  if (!/^\d+$/.test(keepAliveRaw)) {
    errors.keepAlive = "Keep Alive 需为 0–65535 的整数";
  } else {
    const value = Number(keepAliveRaw);
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      errors.keepAlive = "Keep Alive 需为 0–65535 的整数";
    }
  }

  return errors;
}

/** 订阅行校验：空行会被忽略（不提交）；非空行即时校验格式与重复。 */
export function subscriptionRowErrors(
  rows: SubscriptionRow[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  const seen = new Set<string>();
  for (const row of rows) {
    const value = row.filter.trim();
    if (value.length === 0) continue;
    const formatError = validateTopicFilter(value);
    if (formatError) {
      errors[row.key] = formatError;
      continue;
    }
    if (seen.has(value)) {
      errors[row.key] = `订阅 filter 重复：${value}`;
    } else {
      seen.add(value);
    }
  }
  return errors;
}

/** 表单值 → IPC ConnectionInput（锁定状态下连接参数始终取原值，密码保持不动）。 */
export function buildConnectionInput(
  form: ConnectionFormValues,
  original: ConnectionRecord | null,
  locked: boolean,
): ConnectionInput {
  const subscriptions: Subscription[] = form.subscriptions
    .map((row) => ({ filter: row.filter.trim(), qos: row.qos }))
    .filter((sub) => sub.filter.length > 0);
  const processingChain: ProcessorStep[] = form.processingChain.map((step) => ({
    id: step.id,
    kind: step.kind,
  }));

  let password: string | null;
  if (locked) {
    password = null;
  } else if (form.password.length > 0) {
    password = form.password;
  } else if (form.clearPassword && original?.hasPassword) {
    password = "";
  } else {
    password = null;
  }

  const base = {
    name: form.name.trim(),
    subscriptions,
    processingChain,
    password,
  };

  if (locked && original) {
    return {
      ...base,
      id: original.id,
      host: original.host,
      port: original.port,
      tls: original.tls,
      mqttVersion: original.mqttVersion,
      clientId: original.clientId,
      username: original.username,
      keepAliveSecs: original.keepAliveSecs,
      cleanSession: original.cleanSession,
      autoReconnect: original.autoReconnect,
    };
  }

  return {
    ...base,
    id: original ? original.id : null,
    host: form.host.trim(),
    port: Number(form.port.trim()),
    tls: form.tls,
    mqttVersion: form.mqttVersion,
    clientId: form.clientId.trim(),
    username: form.username,
    keepAliveSecs: Number(form.keepAliveSecs.trim()),
    cleanSession: form.cleanSession,
    autoReconnect: form.autoReconnect,
  };
}

/** 仅用于展示的端点摘要。 */
export function endpointSummary(host: string, port: string | number, tls: boolean): string {
  const h = host.trim() || "host";
  const p = String(port).trim() || (tls ? "8883" : "1883");
  return `${tls ? "mqtts" : "mqtt"}://${h}:${p}`;
}
