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
  SubscriptionErrorEvent,
  ThemePreference,
  TopicFilter,
  CategoryMode,
} from "./types";
import { errorMessage } from "./utils";
import { defaultRuntime } from "./format";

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

export type SnapshotResult = "ok" | "error" | "superseded";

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
};

type AppActions = {
  initApp: () => Promise<void>;
  retryBoot: () => Promise<void>;
  retryMessages: () => Promise<void>;
  refreshMessages: (mode?: "initial" | "background") => Promise<SnapshotResult>;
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
/* 模块级非响应式状态（事件合并 / 快照竞态 / 暂停计数）                  */
/* ------------------------------------------------------------------ */

let bootPromise: Promise<void> | null = null;
let listenerPromise: Promise<void> | null = null;
let pendingStatusOverrides: Map<string, ConnectionStatusDto> | null = null;

/** 每次成功吸收事件（按帧合并后）自增；用于快照与事件合并。 */
let messageEpoch = 0;
/** 最近吸收的批次；快照请求期间到达的批次据此补齐。 */
let eventLog: { epoch: number; messages: MessageDto[] }[] = [];
/** 暂停期间已见过的新报文 id，用于「暂停期间 N 条」去重计数。 */
let pausedSeenIds = new Set<number>();
/** 暂停期间按连接累计的「暂停后收到的新报文数」，用于按每连接上限饱和计数。 */
let pausedNewByConnection = new Map<string, number>();
/** rAF 合并的事件队列。 */
let pendingBatch: MessageDto[] = [];
let batchFrame: number | null = null;
/** 仅最新一次快照请求生效。 */
let snapshotSeq = 0;

function resetModuleState(): void {
  messageEpoch = 0;
  eventLog = [];
  resetPausedTracking();
  pendingBatch = [];
  batchFrame = null;
  snapshotSeq = 0;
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

/** 快照做底；请求期间到达的事件只补快照里没有的 id（快照对同 id 更新）。 */
function mergeSnapshot(snapshot: MessageDto[], after: MessageDto[]): MessageDto[] {
  const merged = snapshot.slice();
  const ids = new Set<number>(snapshot.map((m) => m.id));
  for (const msg of after) {
    if (!ids.has(msg.id)) {
      ids.add(msg.id);
      merged.push(msg);
    }
  }
  merged.sort((a, b) => a.id - b.id);
  return merged;
}

function pushEventLog(messages: MessageDto[]): void {
  messageEpoch += 1;
  eventLog.push({ epoch: messageEpoch, messages });
  if (eventLog.length > 400) eventLog.splice(0, eventLog.length - 400);
}

function resetPausedTracking(): void {
  pausedSeenIds = new Set();
  pausedNewByConnection = new Map();
}

/**
 * 暂停期间收到、且仍能被后端缓冲保留（恢复后可补齐）的新报文数。
 * 每连接最多 min(收到数, 每连接上限)：既不会超过上限，也不会漏掉会被恢复的新报文。
 */
function pausedRetainedCount(limit: number): number {
  let total = 0;
  for (const count of pausedNewByConnection.values()) {
    total += Math.min(count, limit);
  }
  return total;
}

function countMessagesByConnection(messages: MessageDto[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const message of messages) {
    counts.set(message.connectionId, (counts.get(message.connectionId) ?? 0) + 1);
  }
  return counts;
}

/**
 * 每连接上限裁剪：每个 connectionId 只保留 id 最大的 `limit` 条，保持全局 id 升序。
 * 输入必须已按 id 升序（store 的 messages 不变式）。
 * 未超限时原样返回同一个数组（调用方可用引用比较判断是否发生了裁剪）。
 */
export function trimMessagesByLimit(
  messages: MessageDto[],
  limit: number,
): MessageDto[] {
  if (messages.length === 0) return messages;
  const counts = countMessagesByConnection(messages);
  let overflow = 0;
  for (const count of counts.values()) {
    if (count > limit) overflow += count - limit;
  }
  if (overflow === 0) return messages;

  const drop = new Map<string, number>();
  for (const [connectionId, count] of counts) {
    if (count > limit) drop.set(connectionId, count - limit);
  }
  const kept: MessageDto[] = [];
  for (const message of messages) {
    const remaining = drop.get(message.connectionId) ?? 0;
    if (remaining > 0) {
      drop.set(message.connectionId, remaining - 1);
    } else {
      kept.push(message);
    }
  }
  return kept;
}

/** 在按 id 升序的 messages 中二分查找某条报文是否仍在缓冲内。 */
function hasMessageId(messages: MessageDto[], id: number): boolean {
  let lo = 0;
  let hi = messages.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midId = messages[mid].id;
    if (midId === id) return true;
    if (midId < id) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/**
 * messages 被裁剪/替换后同步维护选中态：
 * 选中的报文已不在缓冲内（被上限淘汰 / 被清空）→ 清空选择并关闭详情。
 */
function selectionPatch(
  state: Pick<AppState, "selectedMessageId" | "detailOpen">,
  messages: MessageDto[],
): Pick<AppState, "selectedMessageId" | "detailOpen"> {
  if (state.selectedMessageId === null) {
    return { selectedMessageId: null, detailOpen: false };
  }
  if (hasMessageId(messages, state.selectedMessageId)) {
    return {
      selectedMessageId: state.selectedMessageId,
      detailOpen: state.detailOpen,
    };
  }
  return { selectedMessageId: null, detailOpen: false };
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
  toast.error(`订阅失败：${payload.filter}`, {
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
};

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
    const seq = ++snapshotSeq;
    const startEpoch = messageEpoch;
    if (mode === "initial") {
      set({ messagesStatus: "loading", messagesError: null });
    } else {
      set({ syncing: true });
    }
    try {
      const snapshot = await api.getMessages(null);
      if (seq !== snapshotSeq) return "superseded";
      const state = get();
      const after = eventLog
        .filter((entry) => entry.epoch > startEpoch)
        .flatMap((entry) => entry.messages);
      const limit = state.preferences.messageLimitPerConnection;
      // 快照已由后端按上限裁剪，但请求期间到达的事件可能把它重新顶超 → 合并后再按上限裁一次。
      const merged = trimMessagesByLimit(mergeSnapshot(snapshot, after), limit);

      if (state.paused) {
        // 暂停期间仍维持冻结视图：先按上限裁剪整个合并结果（与后端最终缓冲一致），
        // 再取 ≤ 冻结水位的部分；超过水位的新报文只计入「暂停期间 N 条」。
        const newSeen = new Set<number>();
        const newByConnection = new Map<string, number>();
        for (const msg of merged) {
          if (msg.id > state.pausedAtId) {
            newSeen.add(msg.id);
            newByConnection.set(
              msg.connectionId,
              (newByConnection.get(msg.connectionId) ?? 0) + 1,
            );
          }
        }
        pausedSeenIds = newSeen;
        pausedNewByConnection = newByConnection;
        const frozen = merged.filter((m) => m.id <= state.pausedAtId);
        set({
          messages: frozen,
          pausedCount: pausedRetainedCount(limit),
          ...selectionPatch(state, frozen),
          syncing: false,
          resuming: false,
          messagesStatus: "ready",
          messagesError: null,
        });
      } else {
        resetPausedTracking();
        set({
          messages: merged,
          pausedCount: 0,
          ...selectionPatch(state, merged),
          syncing: false,
          resuming: false,
          messagesStatus: "ready",
          messagesError: null,
        });
      }
      return "ok";
    } catch (err) {
      if (seq !== snapshotSeq) return "superseded";
      const message = errorMessage(err);
      const state = get();
      set({
        syncing: false,
        resuming: false,
        messagesError: message,
        messagesStatus:
          mode === "initial"
            ? "error"
            : state.messagesStatus === "loading"
              ? "error"
              : state.messagesStatus,
      });
      if (mode !== "initial") {
        toast.error("同步报文失败", { description: message });
      }
      return "error";
    }
  },

  retryMessages: async () => {
    set({ messagesStatus: "loading", messagesError: null });
    await get().refreshMessages("initial");
  },

  /** 事件批次入口：按 rAF 合并后统一追加 / 计数；暂停时只计数不追加。 */
  ingestBatch: (incoming) => {
    if (!incoming || incoming.length === 0) return;
    pushEventLog(incoming);

    const state = get();
    const limit = state.preferences.messageLimitPerConnection;
    if (state.paused) {
      let changed = false;
      for (const msg of incoming) {
        if (msg.id > state.pausedAtId && !pausedSeenIds.has(msg.id)) {
          pausedSeenIds.add(msg.id);
          pausedNewByConnection.set(
            msg.connectionId,
            (pausedNewByConnection.get(msg.connectionId) ?? 0) + 1,
          );
          changed = true;
        }
      }
      if (changed) {
        // 超出每连接上限的新报文会被后端淘汰，不能计入可恢复的「暂停期间 N 条」。
        const count = pausedRetainedCount(limit);
        if (count !== state.pausedCount) set({ pausedCount: count });
      }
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
    resetPausedTracking();
    set({ paused: true, pausedAtId: lastId, pausedCount: 0 });
  },

  resumeFeed: async () => {
    const state = get();
    if (!state.paused || state.resuming) return;
    set({ resuming: true });
    const seq = ++snapshotSeq;
    const startEpoch = messageEpoch;
    try {
      const snapshot = await api.getMessages(null);
      if (seq !== snapshotSeq) {
        if (get().resuming) set({ resuming: false });
        return;
      }
      const after = eventLog
        .filter((entry) => entry.epoch > startEpoch)
        .flatMap((entry) => entry.messages);
      // 恢复时快照与暂停期间事件合并后同样按当前每连接上限裁剪，和 Rust 缓冲对齐。
      const live = get();
      const limit = live.preferences.messageLimitPerConnection;
      const merged = trimMessagesByLimit(mergeSnapshot(snapshot, after), limit);
      resetPausedTracking();
      set({
        messages: merged,
        paused: false,
        pausedAtId: 0,
        pausedCount: 0,
        ...selectionPatch(live, merged),
        resuming: false,
        syncing: false,
        messagesStatus: "ready",
        messagesError: null,
      });
    } catch (err) {
      if (seq !== snapshotSeq) return;
      set({ resuming: false });
      toast.error("恢复失败，列表仍保持暂停", { description: errorMessage(err) });
    }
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
      toast.error("主题偏好保存失败", { description: errorMessage(err) });
    }
  },

  savePreferences: async (prefs) => {
    try {
      const saved = await api.updatePreferences(prefs);
      set({ preferences: saved });
      toast.success("设置已保存");
      await get().refreshMessages("background");
      return { ok: true };
    } catch (err) {
      const message = errorMessage(err);
      toast.error("保存设置失败", { description: message });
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
      toast.error(`连接「${conn.name}」失败`, { description: message });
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
      toast.error("断开连接失败", { description: errorMessage(err) });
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
      toast.error("保存服务失败", { description: message });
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
        if (state.paused) resetPausedTracking();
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
      toast.success(`已删除服务「${conn?.name ?? "未命名"}」`);
      await get().refreshMessages("background");
      return true;
    } catch (err) {
      toast.error("删除服务失败", { description: errorMessage(err) });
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
      toast.success(prev ? `已保存分类「${saved.name}」` : `已添加分类「${saved.name}」`);
      // 规则变化后缓冲内报文立即重新归类 → 取快照。
      await get().refreshMessages("background");
      return { ok: true, category: saved };
    } catch (err) {
      const message = errorMessage(err);
      toast.error("保存分类失败", { description: message });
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
      toast.success(`已删除分类「${name}」`);
      await get().refreshMessages("background");
      return { ok: true };
    } catch (err) {
      const message = errorMessage(err);
      toast.error("删除分类失败", { description: message });
      return { ok: false, error: message };
    }
  },

  /* ------------------------------ 清空 ------------------------------ */

  clearMessages: async () => {
    const state = get();
    const scope = state.connectionFilter;
    const scopeName = scope
      ? state.connections.find((c) => c.id === scope)?.name ?? "该服务"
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
        if (s.paused) resetPausedTracking();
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
      toast.success(`已清空 ${count} 条报文`, {
        description: scope ? `范围：${scopeName}` : "范围：全部服务",
      });
      // 用后端快照对齐（清空后缓冲已变；上限/快照状态以 Rust 为准）。
      await get().refreshMessages("background");
      return true;
    } catch (err) {
      toast.error("清空报文失败", { description: errorMessage(err) });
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
