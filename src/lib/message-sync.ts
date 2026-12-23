/**
 * 报文同步核心：快照合并 / 每连接上限裁剪 / 暂停簿记 / 快照请求协调器。
 *
 * 设计要点：
 * - **单飞串行**：同一时刻只允许一个 `get_messages` 在飞，其余请求按到达顺序排队。
 * - **refresh 合并**：排队中同 `mode` 的 refresh 合并为一次（结果共享）；resume 不与 refresh 合并，
 *   也不会被refresh 顶掉（到达顺序：先 refresh 后 resume → 先 refresh 再 resume；先 resume 后 refresh →
 *   先 resume（清暂停）再 refresh）。
 * - **局部事件捕获**：fetch 开始到返回期间到达的批次才会被收集并在合并时带上；没有全局有上限的
 *   eventLog（不存在 400 批截断丢消息），无在飞请求时无任何事件驻留。
 * - **暂停簿记**：暂停期间收到的新报文与「可恢复计数」由 `PausedTracker` 封装。
 */
import type { MessageDto } from "./types";

/* ------------------------------------------------------------------ */
/* 纯函数                                                              */
/* ------------------------------------------------------------------ */

/** 快照做底；请求期间到达的事件只补快照里没有的 id（快照对同 id 更新）。 */
export function mergeSnapshot(
  snapshot: MessageDto[],
  afterEvents: MessageDto[],
): MessageDto[] {
  const merged = snapshot.slice();
  const ids = new Set<number>(snapshot.map((m) => m.id));
  for (const msg of afterEvents) {
    if (!ids.has(msg.id)) {
      ids.add(msg.id);
      merged.push(msg);
    }
  }
  merged.sort((a, b) => a.id - b.id);
  return merged;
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
export function hasMessageId(messages: MessageDto[], id: number): boolean {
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

export type SelectionSlice = {
  selectedMessageId: number | null;
  detailOpen: boolean;
};

/**
 * messages 被裁剪/替换后同步维护选中态：
 * 选中的报文已不在缓冲内（被上限淘汰 / 被清空）→ 清空选择并关闭详情。
 */
export function selectionPatch(
  state: SelectionSlice,
  messages: MessageDto[],
): SelectionSlice {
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
/* 暂停簿记                                                            */
/* ------------------------------------------------------------------ */

/**
 * 暂停期间的簿记：
 * - `seen`：暂停后见过的报文 id（去重）；只关心 `id > pausedAtId` 的新报文；
 * - `newByConnection`：按连接累计的暂停后新报文数（用于按每连接上限饱和计数）。
 * 暂停期间收到、且仍能被后端缓冲保留（恢复后可补齐）的新报文数 = Σ per-conn min(k, limit)。
 */
export class PausedTracker {
  private seen = new Set<number>();
  private newByConnection = new Map<string, number>();

  reset(): void {
    this.seen = new Set();
    this.newByConnection = new Map();
  }

  /** 暂停期间收到事件：只把 id > pausedAtId 的新报文计入；返回当前「可恢复新报文数」。 */
  noteEvents(incoming: MessageDto[], pausedAtId: number, limit: number): number {
    for (const msg of incoming) {
      if (msg.id > pausedAtId && !this.seen.has(msg.id)) {
        this.seen.add(msg.id);
        this.newByConnection.set(
          msg.connectionId,
          (this.newByConnection.get(msg.connectionId) ?? 0) + 1,
        );
      }
    }
    return this.retainedCount(limit);
  }

  /** 暂停中应用「已按上限裁剪」的合并结果：从结果重建簿记并返回可恢复新报文数。 */
  rebuildFromMerged(
    merged: MessageDto[],
    pausedAtId: number,
    limit: number,
  ): number {
    this.seen = new Set();
    this.newByConnection = new Map();
    for (const msg of merged) {
      if (msg.id > pausedAtId) {
        this.seen.add(msg.id);
        this.newByConnection.set(
          msg.connectionId,
          (this.newByConnection.get(msg.connectionId) ?? 0) + 1,
        );
      }
    }
    return this.retainedCount(limit);
  }

  /** 当前可恢复新报文数（按每连接上限饱和）。 */
  retainedCount(limit: number): number {
    let total = 0;
    for (const count of this.newByConnection.values()) {
      total += Math.min(count, limit);
    }
    return total;
  }
}

/* ------------------------------------------------------------------ */
/* 快照协调器                                                          */
/* ------------------------------------------------------------------ */

export type SnapshotKind = "refresh" | "resume";
export type SnapshotMode = "initial" | "background";
export type SnapshotResult = "ok" | "error" | "superseded";

export type SnapshotActivity = { syncing: boolean; resuming: boolean };

export type SnapshotCoordinatorOptions = {
  /** 真正发起一次 get_messages。 */
  fetch: () => Promise<MessageDto[]>;
  /**
   * 快照成功返回后同步调用（含请求期间到达的事件）。抛错按该任务失败处理。
   * 由调用方决定合并 / 裁剪 / 暂停冻结 / commit。
   */
  onSnapshot: (
    snapshot: MessageDto[],
    afterEvents: MessageDto[],
    meta: { kind: SnapshotKind; mode: SnapshotMode },
  ) => void;
  /** 某任务失败（fetch reject 或 onSnapshot 抛错）。 */
  onError: (kind: SnapshotKind, mode: SnapshotMode, error: unknown) => void;
  /** 队列 / 在飞状态变化时回调（用于同步 syncing / resuming 标志）。 */
  onActivityChange: (activity: SnapshotActivity) => void;
};

type SnapshotTask = {
  kind: SnapshotKind;
  mode: SnapshotMode;
  resolve: (result: SnapshotResult) => void;
};

function isBackgroundRefresh(task: SnapshotTask | null): boolean {
  return task !== null && task.kind === "refresh" && task.mode === "background";
}

export class SnapshotCoordinator {
  private readonly options: SnapshotCoordinatorOptions;
  private active: SnapshotTask | null = null;
  private readonly pending: SnapshotTask[] = [];
  /** 当前在飞快照的事件捕获；无在飞请求时为 null（不驻留事件）。 */
  private capture: { events: MessageDto[] } | null = null;
  private generation = 0;

  constructor(options: SnapshotCoordinatorOptions) {
    this.options = options;
  }

  /**
   * 吸收一批到达的事件。只有存在在飞快照时才收集：这些事件在合并快照时必须补上。
   * 没有在飞请求时直接丢弃——后续快照由后端缓冲给出（后端已包含这些事件）。
   */
  recordEventBatch(messages: MessageDto[]): void {
    if (this.capture) this.capture.events.push(...messages);
  }

  refresh(mode: SnapshotMode = "background"): Promise<SnapshotResult> {
    return this.enqueue("refresh", mode);
  }

  resume(): Promise<SnapshotResult> {
    return this.enqueue("resume", "background");
  }

  isSyncing(): boolean {
    return this.active?.kind === "refresh" && this.active.mode === "background"
      ? true
      : this.pending.some(isBackgroundRefresh);
  }

  isResuming(): boolean {
    return this.active?.kind === "resume" || this.pending.some((task) => task.kind === "resume");
  }

  /** 重启（retryBoot）时丢弃排队任务与事件捕获；在飞请求的结果将被忽略。 */
  reset(): void {
    this.generation += 1;
    this.capture = null;
    const dropped = this.pending.splice(0, this.pending.length);
    for (const task of dropped) task.resolve("superseded");
    this.active = null;
    this.notify();
  }

  private enqueue(kind: SnapshotKind, mode: SnapshotMode): Promise<SnapshotResult> {
    return new Promise<SnapshotResult>((resolve) => {
      // 排队中的同类请求合并：refresh 仅合并同 mode；resume 只排一次。不会合并正在执行的任务。
      const mergeable = this.pending.find((task) =>
        kind === "resume"
          ? task.kind === "resume"
          : task.kind === "refresh" && task.mode === mode,
      );
      if (mergeable) {
        const resolvePrevious = mergeable.resolve;
        mergeable.resolve = (result) => {
          resolvePrevious(result);
          resolve(result);
        };
        this.notify();
        return;
      }
      this.pending.push({ kind, mode, resolve });
      this.pump();
    });
  }

  private pump(): void {
    if (!this.active) {
      const next = this.pending.shift();
      if (next) {
        this.active = next;
        void this.run(next);
      }
    }
    this.notify();
  }

  private async run(task: SnapshotTask): Promise<void> {
    const generation = this.generation;
    const capture: { events: MessageDto[] } = { events: [] };
    this.capture = capture;

    let snapshot: MessageDto[];
    try {
      snapshot = await this.options.fetch();
    } catch (error) {
      if (this.capture === capture) this.capture = null;
      if (generation !== this.generation) {
        task.resolve("superseded");
        return;
      }
      if (this.active === task) this.active = null;
      task.resolve("error");
      try {
        this.options.onError(task.kind, task.mode, error);
      } finally {
        this.pump();
      }
      return;
    }

    if (this.capture === capture) this.capture = null;
    if (generation !== this.generation) {
      task.resolve("superseded");
      return;
    }
    if (this.active === task) this.active = null;

    try {
      this.options.onSnapshot(snapshot, capture.events, {
        kind: task.kind,
        mode: task.mode,
      });
      task.resolve("ok");
    } catch (error) {
      task.resolve("error");
      try {
        this.options.onError(task.kind, task.mode, error);
      } finally {
        this.pump();
      }
      return;
    }
    this.pump();
  }

  private notify(): void {
    this.options.onActivityChange({
      syncing: this.isSyncing(),
      resuming: this.isResuming(),
    });
  }
}
