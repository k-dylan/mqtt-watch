import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  Bootstrap,
  Category,
  CategoryInput,
  ConnectionInput,
  ConnectionRecord,
  ConnectionStatusDto,
  ExportRequest,
  MessageBatchEvent,
  MessageDto,
  Preferences,
  PublishInput,
  SubscriptionErrorEvent,
} from "./types";
import { t } from "./i18n";

/** 是否运行在 Tauri WebView 内。 */
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * 仅用于开发期在普通浏览器里做界面走查的内存演示后端。
 * 必须同时满足：开发模式 + 非 Tauri 环境 + 显式 `?mock=1`。
 * 生产构建、Tauri 环境与默认 dev 路径都不会启用。
 */
export function isMockMode(): boolean {
  if (!import.meta.env.DEV) return false;
  if (isTauriRuntime()) return false;
  try {
    return new URLSearchParams(window.location.search).get("mock") === "1";
  } catch {
    return false;
  }
}

function notTauriMessage(): string {
  return t(
    "未检测到 Tauri 运行环境。请在 MQTT Watch 桌面应用中打开（开发走查可在浏览器地址后加 ?mock=1）。",
  );
}

type MockBackendInstance = import("./mock").MockBackend;
let mockPromise: Promise<MockBackendInstance> | null = null;

async function getMock(): Promise<MockBackendInstance> {
  // 静态可判定的 DEV 守卫：让生产构建能把演示后端整块摇掉。
  if (!import.meta.env.DEV) {
    throw new Error(t("演示后端仅在开发模式可用。"));
  }
  if (!mockPromise) {
    mockPromise = import("./mock").then((mod) => new mod.MockBackend());
  }
  return mockPromise;
}

export type AppEventMap = {
  "connection-status": ConnectionStatusDto;
  "message-batch": MessageBatchEvent;
  "subscription-error": SubscriptionErrorEvent;
};

/** 订阅后端事件；mock 模式下订阅内存 emitter。 */
export async function listenEvent<K extends keyof AppEventMap>(
  event: K,
  handler: (payload: AppEventMap[K]) => void,
): Promise<UnlistenFn> {
  if (isMockMode()) {
    const mock = await getMock();
    return mock.on(event, handler as (payload: unknown) => void);
  }
  if (!isTauriRuntime()) throw new Error(notTauriMessage());
  return listen<AppEventMap[K]>(event, (e) => handler(e.payload));
}

async function invokeCommand<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (isMockMode()) {
    const mock = await getMock();
    return (await mock.invoke(command, args ?? {})) as T;
  }
  if (!isTauriRuntime()) throw new Error(notTauriMessage());
  return invoke<T>(command, args);
}

/** 与 §4.3 契约一一对应的命令封装（参数对象按契约 camelCase 传递）。 */
export const api = {
  getBootstrap: () => invokeCommand<Bootstrap>("get_bootstrap"),

  saveConnection: (input: ConnectionInput) =>
    invokeCommand<ConnectionRecord>("save_connection", { input }),
  deleteConnection: (id: string) =>
    invokeCommand<null>("delete_connection", { id }),
  connectConnection: (id: string) =>
    invokeCommand<null>("connect_connection", { id }),
  disconnectConnection: (id: string) =>
    invokeCommand<null>("disconnect_connection", { id }),

  saveCategory: (input: CategoryInput) =>
    invokeCommand<Category>("save_category", { input }),
  deleteCategory: (id: string) => invokeCommand<null>("delete_category", { id }),

  updatePreferences: (preferences: Preferences) =>
    invokeCommand<Preferences>("update_preferences", { preferences }),

  publishMessage: (input: PublishInput) =>
    invokeCommand<null>("publish_message", { input }),

  getMessages: (connectionId: string | null = null) =>
    invokeCommand<MessageDto[]>("get_messages", { connectionId }),
  clearMessages: (connectionId: string | null = null) =>
    invokeCommand<null>("clear_messages", { connectionId }),

  exportMessages: (request: ExportRequest) =>
    invokeCommand<null>("export_messages", { request }),
};
