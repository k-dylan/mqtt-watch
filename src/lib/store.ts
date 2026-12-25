import { create } from "zustand";
import { toast } from "sonner";
import { api, listenEvent } from "./ipc";
import type {
  Bootstrap,
  Category,
  CategoryInput,
  ConnectionInput,
  ConnectionRecord,
  ConnectionRuntime,
  ConnectionStatusDto,
  MessageBatchEvent,
  MessageDto,
  Preferences,
  PublishPayloadFormat,
  SubscriptionErrorEvent,
  ThemePreference,
  TopicFilter,
  CategoryMode,
} from "./types";
import { errorMessage } from "./utils";
import { defaultRuntime } from "./format";
import {
  PausedTracker,
  SnapshotCoordinator,
  mergeSnapshot,
  selectionPatch,
  trimMessagesByLimit,
  type SnapshotMode,
  type SnapshotResult,
} from "./message-sync";
import {
  EMPTY_PUBLISH_DRAFT,
  buildPublishInput,
  checkPublishDraft,
  formatPublishPayload,
  parsePublishPayload,
  prettyPrintJsonPayload,
  publishDraftFromMessage,
  type PublishDraft,
} from "./publish";
import { loadSendPanelOpen, saveSendPanelOpen } from "./send-panel-prefs";
import { DEFAULT_TYPOGRAPHY } from "./typography-options";
import { setLanguagePreference, t } from "./i18n";

// 既有测试 / 性能脚本从 store 引入裁剪函数；实现已移到 message-sync。
export { trimMessagesByLimit } from "./message-sync";
export type { SnapshotResult } from "./message-sync";

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

export type DialogState =
  | { kind: "connection"; connectionId: string | null }
  | { kind: "categories"; createNew?: boolean }
  | { kind: "settings" }
  | { kind: "export" }
  | null;

export type ConfirmOptions = {
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void | Promise<void>;
};

export type SendResult = {
  kind: "success" | "error";
  message: string;
  at: number;
};

type AppState = {
  phase: "loading" | "ready" | "error";
  bootError: string | null;

  connections: ConnectionRecord[];
  categories: Category[];
  preferences: Preferences;
  runtimes: Record<string, ConnectionRuntime>;
  subscriptionErrors: Record<string, SubscriptionErrorEvent[]>;

  messages: MessageDto[];
  messagesStatus: "loading" | "ready" | "error";
  messagesError: string | null;
  syncing: boolean;
  resuming: boolean;

  connectionFilter: string | null;
  topicFilter: TopicFilter | null;
  categoryMode: CategoryMode;
  categoryIds: string[];
  keywordInput: string;
  keyword: string;

  paused: boolean;
  pausedAtId: number;
  pausedCount: number;

  selectedMessageId: number | null;
  detailOpen: boolean;
  sidebarCollapsed: boolean;
  dialog: DialogState;
  confirm: ConfirmOptions | null;

  sendPanelOpen: boolean;
  sendDraft: PublishDraft;
  sendingPublish: boolean;
  sendResult: SendResult | null;
};

type AppActions = {
  initApp: () => Promise<void>;
  retryBoot: () => Promise<void>;
  retryMessages: () => Promise<void>;
  refreshMessages: (mode?: SnapshotMode) => Promise<SnapshotResult>;
  ingestBatch: (messages: MessageDto[]) => void;

  pauseFeed: () => void;
  resumeFeed: () => Promise<void>;

  setConnectionFilter: (id: string | null) => void;
  setTopicFilter: (filter: TopicFilter | null) => void;
  setCategoryMode: (mode: "all" | "uncategorized") => void;
  toggleCategory: (id: string) => void;
  resetAllFilters: () => void;
  setKeywordInput: (value: string) => void;
  applyKeyword: (value: string) => void;

  selectMessage: (id: number | null, openDetail?: boolean) => void;
  closeDetail: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;

  setSendPanelOpen: (open: boolean) => void;
  toggleSendPanel: () => void;
  updateSendDraft: (patch: Partial<PublishDraft>) => void;
  setSendPayloadFormat: (format: PublishPayloadFormat) => void;
  prefillSendDraftFromMessage: (message: MessageDto) => void;
  sendPublishDraft: () => Promise<void>;

  openConnectionDialog: (connectionId: string | null) => void;
  openCategoriesDialog: (options?: { createNew?: boolean }) => void;
  openSettingsDialog: () => void;
  openExportDialog: () => void;
  closeDialog: () => void;
  openConfirm: (options: ConfirmOptions) => void;
  closeConfirm: () => void;

  setTheme: (theme: ThemePreference) => Promise<void>;
  connectConnection: (id: string) => Promise<void>;
  disconnectConnection: (id: string) => Promise<void>;
  saveConnection: (
    input: ConnectionInput,
  ) => Promise<{ ok: boolean; record?: ConnectionRecord; error?: string }>;
  deleteConnection: (id: string) => Promise<boolean>;
  saveCategory: (
    input: CategoryInput,
  ) => Promise<{ ok: boolean; category?: Category; error?: string }>;
  deleteCategory: (id: string) => Promise<{ ok: boolean; error?: string }>;
  savePreferences: (prefs: Preferences) => Promise<{ ok: boolean; error?: string }>;
  clearMessages: () => Promise<boolean>;
  dismissSubscriptionError: (connectionId: string, filter?: string) => void;
};

export type AppStore = AppState & AppActions;

/* ------------------------------------------------------------------ */
/* 模块级非响应式状态（同步协调器 / 暂停簿记 / 监听与引导）             */
/* ------------------------------------------------------------------ */

let bootPromise: Promise<void> | null = null;
let listenerPromise: Promise<void> | null = null;
let pendingStatusOverrides: Map<string, ConnectionStatusDto> | null = null;

/** 快照同步：单飞串行 + 局部事件捕获（实现见 message-sync.ts）。 */
let snapshotSync!: SnapshotCoordinator;
/** 暂停期间的新报文 / 可恢复计数簿记。 */
const pausedTracker = new PausedTracker();
/** rAF 合并的事件队列。 */
let pendingBatch: MessageDto[] = [];
let batchFrame: number | null = null;

function resetModuleState(): void {
  pendingBatch = [];
  batchFrame = null;
  pausedTracker.reset();
  snapshotSync.reset();
  pendingStatusOverrides = null;
}

function runtimeFromDto(dto: ConnectionStatusDto): ConnectionRuntime {
  return {
    status: dto.status,
    error: dto.error ?? null,
    retryInMs: dto.retryInMs ?? null,
  };
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/* ------------------------------------------------------------------ */
/* 事件处理                                                            */
/* ------------------------------------------------------------------ */

function applyStatusEvent(dto: ConnectionStatusDto): void {
  useApp.setState((state) => {
    let subscriptionErrors = state.subscriptionErrors;
    if (dto.status !== "connected" && subscriptionErrors[dto.connectionId]?.length) {
      subscriptionErrors = omitKey(subscriptionErrors, dto.connectionId);
    }
    return {
      runtimes: {
        ...state.runtimes,
        [dto.connectionId]: runtimeFromDto(dto),
      },
      subscriptionErrors,
      // A send outcome belongs to the connection state it was produced in.
      // Do not let an old "已交给…" message mask a later disconnect/reconnect.
      sendResult:
        state.sendResult && state.sendDraft.connectionId === dto.connectionId
          ? null
          : state.sendResult,
    };
  });
}

function handleStatusEvent(dto: ConnectionStatusDto): void {
  if (!dto || typeof dto.connectionId !== "string") return;
  if (pendingStatusOverrides) pendingStatusOverrides.set(dto.connectionId, dto);
  applyStatusEvent(dto);
}

function handleMessageBatch(payload: MessageBatchEvent): void {
  if (!payload || !Array.isArray(payload.messages) || payload.messages.length === 0) return;
  pendingBatch.push(...payload.messages);
  if (batchFrame !== null) return;
  const flush = () => {
    batchFrame = null;
    const batch = pendingBatch;
    pendingBatch = [];
    if (batch.length > 0) useApp.getState().ingestBatch(batch);
  };
  if (typeof requestAnimationFrame === "function") {
    batchFrame = requestAnimationFrame(flush);
  } else {
    batchFrame = window.setTimeout(flush, 16);
  }
}

function handleSubscriptionError(payload: SubscriptionErrorEvent): void {
  if (!payload || typeof payload.connectionId !== "string") return;
  useApp.setState((state) => {
    const list = state.subscriptionErrors[payload.connectionId] ?? [];
    const next = [...list.filter((e) => e.filter !== payload.filter), { ...payload }];
    return {
      subscriptionErrors: { ...state.subscriptionErrors, [payload.connectionId]: next },
    };
  });
  const name =
    useApp.getState().connections.find((c) => c.id === payload.connectionId)?.name ??
    payload.connectionId;
  toast.error(t("订阅失败：{filter}", { filter: payload.filter }), {
    description: `${name} · ${payload.error}`,
  });
}

/** 先监听再拉取：所有事件监听在此注册，initApp 会 await 它之后才调 get_bootstrap。 */
function ensureListeners(): Promise<void> {
  if (!listenerPromise) {
    listenerPromise = Promise.all([
      listenEvent("connection-status", handleStatusEvent),
      listenEvent("message-batch", handleMessageBatch),
      listenEvent("subscription-error", handleSubscriptionError),
    ])
      .then(() => undefined)
      .catch((err: unknown) => {
        listenerPromise = null;
        throw err;
      });
  }
  return listenerPromise;
}

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

const INITIAL_PREFERENCES: Preferences = {
  messageLimitPerConnection: 20000,
  theme: "system",
  language: "system",
  ...DEFAULT_TYPOGRAPHY,
};

/** 打开发送区时的默认目标：当前筛选服务优先，其次第一个已连接服务。 */
function connectedSendFallback(
  state: Pick<AppStore, "connections" | "runtimes" | "connectionFilter">,
): string | null {
  const filterId = state.connectionFilter;
  if (filterId && state.runtimes[filterId]?.status === "connected") return filterId;
  return (
    state.connections.find(
      (connection) => state.runtimes[connection.id]?.status === "connected",
    )?.id ?? null
  );
}

export const useApp = create<AppStore>()((set, get) => ({
  phase: "loading",
  bootError: null,

  connections: [],
  categories: [],
  preferences: INITIAL_PREFERENCES,
  runtimes: {},
  subscriptionErrors: {},

  messages: [],
  messagesStatus: "loading",
  messagesError: null,
  syncing: false,
  resuming: false,

  connectionFilter: null,
  topicFilter: null,
  categoryMode: "all",
  categoryIds: [],
  keywordInput: "",
  keyword: "",

  paused: false,
  pausedAtId: 0,
  pausedCount: 0,

  selectedMessageId: null,
  detailOpen: false,
  sidebarCollapsed: false,
  dialog: null,
  confirm: null,

  sendPanelOpen: loadSendPanelOpen(),
  sendDraft: EMPTY_PUBLISH_DRAFT,
  sendingPublish: false,
  sendResult: null,

  /* ------------------------------ 启动 ------------------------------ */

  initApp: async () => {
    if (bootPromise) return bootPromise;
    const run = (async () => {
      pendingStatusOverrides = new Map();
      set({ phase: "loading", bootError: null });
      try {
        await ensureListeners();
        const boot: Bootstrap = await api.getBootstrap();
        const runtimes: Record<string, ConnectionRuntime> = {};
        for (const conn of boot.connections) {
          const dto = boot.statuses.find((s) => s.connectionId === conn.id);
          runtimes[conn.id] = dto ? runtimeFromDto(dto) : defaultRuntime();
        }
        // 拉取期间到达的状态事件比 bootstrap 快照更新，覆盖上去避免旧快照回退。
        if (pendingStatusOverrides) {
          for (const [id, dto] of pendingStatusOverrides) {
            runtimes[id] = runtimeFromDto(dto);
          }
        }
        pendingStatusOverrides = null;
        setLanguagePreference(boot.preferences.language);
        set({
          connections: boot.connections,
          categories: boot.categories,
          preferences: boot.preferences,
          runtimes,
          phase: "ready",
          connectionFilter: null,
          topicFilter: null,
          categoryMode: "all",
          categoryIds: [],
          keywordInput: "",
          keyword: "",
          selectedMessageId: null,
          detailOpen: false,
        });
        if (get().sendPanelOpen) get().setSendPanelOpen(true);
        await get().refreshMessages("initial");
      } catch (err) {
        pendingStatusOverrides = null;
        set({ phase: "error", bootError: errorMessage(err) });
      } finally {
        bootPromise = null;
      }
    })();
    bootPromise = run;
    return run;
  },

  retryBoot: async () => {
    resetModuleState();
    await get().initApp();
  },

  /* ------------------------------ 报文同步 ------------------------------ */

  refreshMessages: async (mode = "background") => {
    if (mode === "initial") set({ messagesStatus: "loading", messagesError: null });
    return snapshotSync.refresh(mode);
  },

  retryMessages: async () => {
    await get().refreshMessages("initial");
  },

  /** 事件批次入口：按 rAF 合并后统一追加 / 计数；暂停时只计数不追加。 */
  ingestBatch: (incoming) => {
    if (!incoming || incoming.length === 0) return;
    // 在飞快照会局部收集事件并在合并时补齐；没有在飞快照时无需记录（后端快照已包含）。
    snapshotSync.recordEventBatch(incoming);

    const state = get();
    const limit = state.preferences.messageLimitPerConnection;
    if (state.paused) {
      // 暂停期间只计数不追加；按每连接上限饱和，超出上限的新报文后端会淘汰、恢复后不会出现。
      const count = pausedTracker.noteEvents(incoming, state.pausedAtId, limit);
      if (count !== state.pausedCount) set({ pausedCount: count });
      return;
    }

    const current = state.messages;
    const lastId = current.length > 0 ? current[current.length - 1].id : 0;
    const fresh: MessageDto[] = [];
    const seen = new Set<number>();
    for (const msg of incoming) {
      if (msg.id > lastId && !seen.has(msg.id)) {
        seen.add(msg.id);
        fresh.push(msg);
      }
    }
    if (fresh.length === 0) return;
    fresh.sort((a, b) => a.id - b.id);
    const combined = current.concat(fresh);

    // 快路径：总条数不超过每连接上限时，任何单个连接都不可能超限，无需按连接计数。
    if (combined.length <= limit) {
      set({ messages: combined });
      return;
    }
    // 满缓冲 / 多连接：仅此时做一次 O(n) 按连接计数与裁剪，保持每连接只留 id 最大的 N 条。
    const next = trimMessagesByLimit(combined, limit);
    if (next === combined) {
      set({ messages: combined });
      return;
    }
    set({
      messages: next,
      ...selectionPatch(state, next),
    });
  },

  /* ------------------------------ 暂停 / 恢复 ------------------------------ */

  pauseFeed: () => {
    const state = get();
    if (state.paused || state.messagesStatus !== "ready") return;
    const lastId =
      state.messages.length > 0 ? state.messages[state.messages.length - 1].id : 0;
    pausedTracker.reset();
    set({ paused: true, pausedAtId: lastId, pausedCount: 0 });
  },

  resumeFeed: async () => {
    const state = get();
    if (!state.paused || state.resuming) return;
    // 由快照协调器排队：resume 不会被后台 refresh 顶掉；失败时保持暂停并提示，标志由队列清理。
    await snapshotSync.resume();
  },

  /* ------------------------------ 筛选 ------------------------------ */

  setConnectionFilter: (id) => {
    const state = get();
    if (state.connectionFilter === id) return;
    set({
      connectionFilter: id,
      topicFilter: null,
      selectedMessageId: null,
      detailOpen: false,
    });
  },

  setTopicFilter: (filter) => set({ topicFilter: filter }),

  setCategoryMode: (mode) => {
    set({ categoryMode: mode, categoryIds: [] });
  },

  toggleCategory: (id) => {
    const state = get();
    if (!state.categories.some((c) => c.id === id)) return;
    if (state.categoryMode === "custom") {
      const has = state.categoryIds.includes(id);
      const next = has
        ? state.categoryIds.filter((x) => x !== id)
        : [...state.categoryIds, id];
      if (next.length === 0) {
        set({ categoryMode: "all", categoryIds: [] });
      } else {
        set({ categoryMode: "custom", categoryIds: next });
      }
    } else {
      set({ categoryMode: "custom", categoryIds: [id] });
    }
  },

  resetAllFilters: () => {
    set({
      connectionFilter: null,
      topicFilter: null,
      categoryMode: "all",
      categoryIds: [],
      keywordInput: "",
      keyword: "",
    });
  },

  setKeywordInput: (value) => set({ keywordInput: value }),

  applyKeyword: (value) => {
    if (get().keyword !== value) set({ keyword: value });
  },

  /* ------------------------------ 选择 / 详情 ------------------------------ */

  selectMessage: (id, openDetail = false) => {
    if (id === null) {
      set({ selectedMessageId: null, detailOpen: false });
      return;
    }
    set((state) => ({
      selectedMessageId: id,
      detailOpen: openDetail ? true : state.detailOpen,
    }));
  },

  closeDetail: () => set({ detailOpen: false }),

  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),

  /* ---------------------------- 发送报文 ---------------------------- */

  setSendPanelOpen: (open) => {
    if (open) {
      const state = get();
      const filterId = state.connectionFilter;
      const filterConnected =
        filterId != null && state.runtimes[filterId]?.status === "connected";
      const selectedConnected =
        state.runtimes[state.sendDraft.connectionId]?.status === "connected";
      // 当前筛选的是一个已连接服务时，它就是本次发送的默认目标；否则沿用
      // 仍然有效的已选服务，最后才回退到第一个已连接服务。
      const preferred = filterConnected
        ? filterId
        : selectedConnected
          ? null
          : connectedSendFallback(state);
      if (preferred && preferred !== state.sendDraft.connectionId) {
        set({
          sendDraft: { ...state.sendDraft, connectionId: preferred },
          sendResult: null,
        });
      }
    }
    set({ sendPanelOpen: open });
    saveSendPanelOpen(open);
  },

  toggleSendPanel: () => {
    get().setSendPanelOpen(!get().sendPanelOpen);
  },

  updateSendDraft: (patch) => {
    if (get().sendingPublish) return;
    set((state) => ({
      sendDraft: { ...state.sendDraft, ...patch },
      sendResult: null,
    }));
  },

  setSendPayloadFormat: (format) => {
    const state = get();
    if (state.sendingPublish || state.sendDraft.payloadFormat === format) return;
    const draft = state.sendDraft;
    let payload = draft.payload;
    const parsed = parsePublishPayload(draft.payloadFormat, draft.payload);
    if (parsed.ok) {
      const formatted = formatPublishPayload(format, parsed.bytes);
      if (!formatted.ok) {
        toast.error(t("无法切换 Payload 格式"), { description: formatted.error });
        return;
      }
      payload = formatted.text;
      if (format === "text") {
        const pretty = prettyPrintJsonPayload(payload);
        if (pretty.ok) payload = pretty.text;
      }
    }
    set({
      sendDraft: { ...draft, payloadFormat: format, payload },
      sendResult: null,
    });
  },

  prefillSendDraftFromMessage: (message) => {
    const next = publishDraftFromMessage(message);
    if (next.payloadFormat === "text") {
      const pretty = prettyPrintJsonPayload(next.payload);
      if (pretty.ok) next.payload = pretty.text;
    }
    set({
      sendDraft: next,
      sendPanelOpen: true,
      detailOpen: false,
      sendResult: null,
    });
    saveSendPanelOpen(true);
  },

  sendPublishDraft: async () => {
    const state = get();
    if (state.sendingPublish) return;
    const draft = state.sendDraft;
    const connection = state.connections.find(
      (candidate) => candidate.id === draft.connectionId,
    );
    if (!connection) {
      set({
        sendResult: { kind: "error", message: t("请选择已连接的服务。"), at: Date.now() },
      });
      return;
    }
    if (state.runtimes[connection.id]?.status !== "connected") {
      set({
        sendResult: {
          kind: "error",
          message: t("服务「{name}」当前未连接，报文未发送。请先连接后再试。", {
            name: connection.name,
          }),
          at: Date.now(),
        },
      });
      return;
    }
    const checked = checkPublishDraft(draft);
    if (!checked.ok) {
      set({
        sendResult: { kind: "error", message: checked.error, at: Date.now() },
      });
      return;
    }

    set({ sendingPublish: true, sendResult: null });
    try {
      await api.publishMessage(buildPublishInput(draft, checked.bytes));
      if (get().sendDraft === draft) {
        set({
          sendResult: {
            kind: "success",
            message: t("已交给「{name}」连接发送", { name: connection.name }),
            at: Date.now(),
          },
        });
      }
    } catch (err) {
      if (get().sendDraft === draft) {
        set({
          sendResult: { kind: "error", message: errorMessage(err), at: Date.now() },
        });
      }
    } finally {
      set({ sendingPublish: false });
    }
  },

  /* ------------------------------ 弹窗 ------------------------------ */

  openConnectionDialog: (connectionId) =>
    set({ dialog: { kind: "connection", connectionId } }),
  openCategoriesDialog: (options) =>
    set({ dialog: { kind: "categories", createNew: options?.createNew ?? false } }),
  openSettingsDialog: () => set({ dialog: { kind: "settings" } }),
  openExportDialog: () => set({ dialog: { kind: "export" } }),
  closeDialog: () => set({ dialog: null }),
  openConfirm: (options) => set({ confirm: options }),
  closeConfirm: () => set({ confirm: null }),

  /* ------------------------------ 主题 / 偏好 ------------------------------ */

  setTheme: async (theme) => {
    const previous = get().preferences.theme;
    if (previous === theme) return;
    set((state) => ({ preferences: { ...state.preferences, theme } }));
    try {
      const saved = await api.updatePreferences({ ...get().preferences, theme });
      set((state) => ({ preferences: { ...state.preferences, theme: saved.theme } }));
    } catch (err) {
      if (get().preferences.theme === theme) {
        set((state) => ({ preferences: { ...state.preferences, theme: previous } }));
      }
      toast.error(t("主题偏好保存失败"), { description: errorMessage(err) });
    }
  },

  savePreferences: async (prefs) => {
    try {
      const saved = await api.updatePreferences(prefs);
      setLanguagePreference(saved.language);
      set({ preferences: saved });
      toast.success(t("设置已保存"));
      await get().refreshMessages("background");
      return { ok: true };
    } catch (err) {
      const message = errorMessage(err);
      toast.error(t("保存设置失败"), { description: message });
      return { ok: false, error: message };
    }
  },

  /* ------------------------------ 连接 ------------------------------ */

  connectConnection: async (id) => {
    const conn = get().connections.find((c) => c.id === id);
    if (!conn) return;
    set((state) => ({
      runtimes: {
        ...state.runtimes,
        [id]: { status: "connecting", error: null, retryInMs: null },
      },
      subscriptionErrors: omitKey(state.subscriptionErrors, id),
    }));
    try {
      await api.connectConnection(id);
    } catch (err) {
      const message = errorMessage(err);
      const current = get().runtimes[id];
      if (!current || current.status === "connecting" || current.status === "disconnected") {
        set((state) => ({
          runtimes: {
            ...state.runtimes,
            [id]: { status: "disconnected", error: message, retryInMs: null },
          },
        }));
      }
      toast.error(t("连接「{name}」失败", { name: conn.name }), { description: message });
    }
  },

  disconnectConnection: async (id) => {
    try {
      await api.disconnectConnection(id);
      set((state) => ({
        runtimes: {
          ...state.runtimes,
          [id]: { status: "disconnected", error: null, retryInMs: null },
        },
      }));
    } catch (err) {
      toast.error(t("断开连接失败"), { description: errorMessage(err) });
    }
  },

  saveConnection: async (input) => {
    const prev = input.id
      ? get().connections.find((c) => c.id === input.id)
      : undefined;
    const prevChain = prev ? JSON.stringify(prev.processingChain) : null;
    try {
      const record = await api.saveConnection(input);
      const isNew = !prev;
      set((state) => {
        const exists = state.connections.some((c) => c.id === record.id);
        const connections = exists
          ? state.connections.map((c) => (c.id === record.id ? record : c))
          : [...state.connections, record];
        return {
          connections,
          runtimes: state.runtimes[record.id]
            ? state.runtimes
            : { ...state.runtimes, [record.id]: defaultRuntime() },
          subscriptionErrors: omitKey(state.subscriptionErrors, record.id),
          ...(isNew
            ? {
                connectionFilter: record.id,
                topicFilter: null,
                selectedMessageId: null,
                detailOpen: false,
              }
            : {}),
        };
      });
      const chainChanged =
        prevChain !== null && prevChain !== JSON.stringify(record.processingChain);
      if (chainChanged) {
        // 处理链变化后，后端会按新链重算缓冲区内报文 → 重新取快照。
        await get().refreshMessages("background");
      }
      return { ok: true, record };
    } catch (err) {
      const message = errorMessage(err);
      toast.error(t("保存服务失败"), { description: message });
      return { ok: false, error: message };
    }
  },

  deleteConnection: async (id) => {
    const conn = get().connections.find((c) => c.id === id);
    try {
      await api.deleteConnection(id);
      set((state) => {
        const remaining = state.messages.filter((m) => m.connectionId !== id);
        const selectedStillExists =
          state.selectedMessageId !== null &&
          remaining.some((m) => m.id === state.selectedMessageId);
        const wasFiltered = state.connectionFilter === id;
        if (state.paused) pausedTracker.reset();
        return {
          connections: state.connections.filter((c) => c.id !== id),
          runtimes: omitKey(state.runtimes, id),
          subscriptionErrors: omitKey(state.subscriptionErrors, id),
          messages: remaining,
          connectionFilter: wasFiltered ? null : state.connectionFilter,
          topicFilter: wasFiltered ? null : state.topicFilter,
          selectedMessageId: selectedStillExists ? state.selectedMessageId : null,
          detailOpen: selectedStillExists ? state.detailOpen : false,
          ...(state.paused ? { pausedCount: 0 } : {}),
          dialog:
            state.dialog?.kind === "connection" && state.dialog.connectionId === id
              ? null
              : state.dialog,
        };
      });
      toast.success(
        t("已删除服务「{name}」", { name: conn?.name ?? t("未命名") }),
      );
      await get().refreshMessages("background");
      return true;
    } catch (err) {
      toast.error(t("删除服务失败"), { description: errorMessage(err) });
      return false;
    }
  },

  /* ------------------------------ 分类 ------------------------------ */

  saveCategory: async (input) => {
    const prev = input.id
      ? get().categories.find((c) => c.id === input.id)
      : undefined;
    try {
      const saved = await api.saveCategory(input);
      set((state) => ({
        categories: state.categories.some((c) => c.id === saved.id)
          ? state.categories.map((c) => (c.id === saved.id ? saved : c))
          : [...state.categories, saved],
      }));
      toast.success(
        prev
          ? t("已保存分类「{name}」", { name: saved.name })
          : t("已添加分类「{name}」", { name: saved.name }),
      );
      // 规则变化后缓冲内报文立即重新归类 → 取快照。
      await get().refreshMessages("background");
      return { ok: true, category: saved };
    } catch (err) {
      const message = errorMessage(err);
      toast.error(t("保存分类失败"), { description: message });
      return { ok: false, error: message };
    }
  },

  deleteCategory: async (id) => {
    const name = get().categories.find((c) => c.id === id)?.name ?? "";
    try {
      await api.deleteCategory(id);
      const state = get();
      let categoryIds = state.categoryIds;
      let categoryMode: CategoryMode = state.categoryMode;
      if (categoryIds.includes(id)) {
        categoryIds = categoryIds.filter((x) => x !== id);
        if (categoryMode === "custom" && categoryIds.length === 0) categoryMode = "all";
      }
      set({
        categories: state.categories.filter((c) => c.id !== id),
        categoryIds,
        categoryMode,
      });
      toast.success(t("已删除分类「{name}」", { name }));
      await get().refreshMessages("background");
      return { ok: true };
    } catch (err) {
      const message = errorMessage(err);
      toast.error(t("删除分类失败"), { description: message });
      return { ok: false, error: message };
    }
  },

  /* ------------------------------ 清空 ------------------------------ */

  clearMessages: async () => {
    const state = get();
    const scope = state.connectionFilter;
    const scopeName = scope
      ? state.connections.find((c) => c.id === scope)?.name ?? t("该服务")
      : null;
    const count = scope
      ? state.messages.filter((m) => m.connectionId === scope).length
      : state.messages.length;
    try {
      await api.clearMessages(scope);
      set((s) => {
        const messages = scope
          ? s.messages.filter((m) => m.connectionId !== scope)
          : [];
        const selectedStillExists =
          s.selectedMessageId !== null && messages.some((m) => m.id === s.selectedMessageId);
        if (s.paused) pausedTracker.reset();
        return {
          messages,
          topicFilter: null,
          selectedMessageId: selectedStillExists ? s.selectedMessageId : null,
          detailOpen: selectedStillExists ? s.detailOpen : false,
          ...(s.paused
            ? {
                pausedCount: 0,
                ...(scope === null ? { pausedAtId: 0 } : {}),
              }
            : {}),
        };
      });
      toast.success(t("已清空 {count} 条报文", { count }), {
        description: scope
          ? t("范围：{name}", { name: scopeName ?? "" })
          : t("范围：全部服务"),
      });
      // 用后端快照对齐（清空后缓冲已变；上限/快照状态以 Rust 为准）。
      await get().refreshMessages("background");
      return true;
    } catch (err) {
      toast.error(t("清空报文失败"), { description: errorMessage(err) });
      return false;
    }
  },

  /* ------------------------------ 订阅错误提示 ------------------------------ */

  dismissSubscriptionError: (connectionId, filter) => {
    set((state) => {
      const list = state.subscriptionErrors[connectionId];
      if (!list || list.length === 0) return state;
      if (filter === undefined) {
        return { subscriptionErrors: omitKey(state.subscriptionErrors, connectionId) };
      }
      const next = list.filter((e) => e.filter !== filter);
      if (next.length === 0) {
        return { subscriptionErrors: omitKey(state.subscriptionErrors, connectionId) };
      }
      return {
        subscriptionErrors: { ...state.subscriptionErrors, [connectionId]: next },
      };
    });
  },
}));

/* ------------------------------------------------------------------ */
/* 快照协调器接线（单飞串行 / 事件局部捕获 / 暂停簿记）                 */
/* ------------------------------------------------------------------ */

snapshotSync = new SnapshotCoordinator({
  fetch: () => api.getMessages(null),

  onSnapshot: (snapshot, afterEvents, meta) => {
    const state = useApp.getState();
    const limit = state.preferences.messageLimitPerConnection;
    // 快照已由后端按上限裁剪，但请求期间到达的事件可能把它重新顶超 → 合并后再按上限裁一次。
    const merged = trimMessagesByLimit(mergeSnapshot(snapshot, afterEvents), limit);

    if (meta.kind === "resume") {
      // 恢复成功：用合并结果替换冻结视图并清空暂停状态 / 簿记。
      pausedTracker.reset();
      useApp.setState({
        messages: merged,
        paused: false,
        pausedAtId: 0,
        pausedCount: 0,
        ...selectionPatch(state, merged),
        messagesStatus: "ready",
        messagesError: null,
      });
      return;
    }

    if (state.paused) {
      // 暂停期间仍维持冻结视图：先按上限裁剪整个合并结果（与后端最终缓冲一致），
      // 再取 ≤ 冻结水位的部分；超过水位的新报文只计入「暂停期间 N 条」。
      const pausedCount = pausedTracker.rebuildFromMerged(
        merged,
        state.pausedAtId,
        limit,
      );
      const frozen = merged.filter((m) => m.id <= state.pausedAtId);
      useApp.setState({
        messages: frozen,
        pausedCount,
        ...selectionPatch(state, frozen),
        messagesStatus: "ready",
        messagesError: null,
      });
    } else {
      pausedTracker.reset();
      useApp.setState({
        messages: merged,
        pausedCount: 0,
        ...selectionPatch(state, merged),
        messagesStatus: "ready",
        messagesError: null,
      });
    }
  },

  onError: (kind, mode, error) => {
    const message = errorMessage(error);
    if (kind === "resume") {
      toast.error(t("恢复失败，列表仍保持暂停"), { description: message });
      return;
    }
    const state = useApp.getState();
    useApp.setState({
      messagesError: message,
      messagesStatus:
        mode === "initial"
          ? "error"
          : state.messagesStatus === "loading"
            ? "error"
            : state.messagesStatus,
    });
    if (mode !== "initial") toast.error(t("同步报文失败"), { description: message });
  },

  onActivityChange: ({ syncing, resuming }) => {
    const state = useApp.getState();
    if (state.syncing !== syncing || state.resuming !== resuming) {
      useApp.setState({ syncing, resuming });
    }
  },
});
