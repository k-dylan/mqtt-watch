/**
 * 前端与 Rust 后端共享的 IPC 类型定义。
 * 与 src-tauri/src/models.rs 的 Rust DTO 保持一致（camelCase 序列化）。
 */

export type ThemePreference = "system" | "light" | "dark";

/** 界面语言偏好；`system` 按系统语言解析（中文系统→简体中文，其余→English）。 */
export type LanguagePreference = "system" | "zh-CN" | "en-US";

/** 界面字体预设；取值与 `src-tauri/src/models.rs` 的 UiFontPreference 对应。 */
export type UiFontPreference = "system" | "pingfang" | "songti" | "kaiti";

/** 报文/代码等宽字体预设；取值与 Rust 的 MonoFontPreference 对应。 */
export type MonoFontPreference = "system" | "sf-mono" | "menlo" | "monaco";

export type Preferences = {
  messageLimitPerConnection: number;
  theme: ThemePreference;
  language: LanguagePreference;
  uiFont: UiFontPreference;
  uiFontSize: number;
  monoFont: MonoFontPreference;
  monoFontSize: number;
};

export type MqttVersion = "3.1.1" | "5";
export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export type Subscription = { filter: string; qos: 0 | 1 | 2 };

export type ProcessorKind = "gzip" | "base64" | "hex";
export type ProcessorStep = { id: string; kind: ProcessorKind };

export type ConnectionConfig = {
  id: string;
  name: string;
  host: string;
  port: number;
  tls: boolean;
  mqttVersion: MqttVersion;
  clientId: string;
  username: string;
  keepAliveSecs: number;
  cleanSession: boolean;
  autoReconnect: boolean;
  subscriptions: Subscription[];
  processingChain: ProcessorStep[];
};

export type ConnectionRecord = ConnectionConfig & { hasPassword: boolean };

export type ConnectionInput = Omit<ConnectionConfig, "id"> & {
  id: string | null;
  /** null 保留原密码（新建则无密码）；"" 清除；非空设置 */
  password: string | null;
};

export type Category = { id: string; name: string; color: string; filters: string[] };
export type CategoryInput = {
  id: string | null;
  name: string;
  color: string;
  filters: string[];
};

export type ProcessingStatus = "original" | "ok" | "error";

export type MessageDto = {
  id: number;
  connectionId: string;
  /** Unix epoch milliseconds */
  receivedAt: number;
  topic: string;
  qos: 0 | 1 | 2;
  retain: boolean;
  payloadBase64: string;
  payloadBytes: number;
  categoryIds: string[];
  processingStatus: ProcessingStatus;
  processedPayloadBase64: string | null;
  processedPayloadBytes: number | null;
  processingError: string | null;
};

export type ConnectionStatusDto = {
  connectionId: string;
  status: ConnectionStatus;
  error?: string | null;
  retryInMs?: number | null;
};

export type Bootstrap = {
  version: number;
  connections: ConnectionRecord[];
  categories: Category[];
  preferences: Preferences;
  statuses: ConnectionStatusDto[];
};

export type ExportFilters = {
  connectionId: string | null;
  connectionName: string | null;
  categoryMode: CategoryMode;
  categoryIds: string[];
  categoryNames: string[];
  topic: string | null;
  keyword: string;
};

export type ExportFormat = "json" | "csv";

export type ExportRequest = {
  format: ExportFormat;
  path: string;
  /** 按当前显示顺序传入 */
  messageIds: number[];
  filters: ExportFilters;
};

export type PublishPayloadFormat = "text" | "hex" | "base64";

/** `publish_message` 的入参：payload 统一用标准 Base64 传输原始字节。 */
export type PublishInput = {
  connectionId: string;
  topic: string;
  payloadBase64: string;
  qos: 0 | 1 | 2;
  retain: boolean;
};

/* ---------- 事件负载 ---------- */

export type MessageBatchEvent = { messages: MessageDto[] };

export type SubscriptionErrorEvent = {
  connectionId: string;
  filter: string;
  error: string;
};

/* ---------- 前端视图类型 ---------- */

export type CategoryMode = "all" | "uncategorized" | "custom";

export type TopicFilter =
  | { kind: "group"; path: string }
  | { kind: "exact"; topic: string };

export type ConnectionRuntime = {
  status: ConnectionStatus;
  error: string | null;
  retryInMs: number | null;
};

export type PayloadViewKind = "text" | "json" | "hex";
export type PayloadSource = "processed" | "original";
