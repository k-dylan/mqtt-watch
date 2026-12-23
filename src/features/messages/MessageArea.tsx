import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUp,
  ChevronRight,
  Hash,
  ListFilter,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  RadioTower,
  RefreshCw,
  RotateCcw,
  Tags,
  WifiOff,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { StatusDot } from "@/components/StatusDot";
import { useApp } from "@/lib/store";
import { useScopedMessages, useVisibleMessages } from "@/hooks/useMessages";
import { countUnseenMessages } from "@/lib/filter";
import {
  effectiveStatus,
  formatNumber,
  statusLabel,
  STATUS_TEXT_CLASS,
} from "@/lib/format";
import { topicFilterKey, topicFilterToText } from "@/lib/topic-filter";
import { cn } from "@/lib/utils";
import type { ConnectionRecord, ConnectionRuntime } from "@/lib/types";
import { CategoryStrip } from "@/features/categories/CategoryStrip";
import { MessageEmptyState, type EmptyAction } from "./MessageEmptyState";
import { MessageTable } from "./MessageTable";
import { MessageToolbar } from "./MessageToolbar";
import { MessageDetailSheet } from "./MessageDetailSheet";

type EmptySpec = {
  icon: ReactNode;
  title: string;
  description: ReactNode;
  actions?: EmptyAction[];
  extra?: ReactNode;
  tone?: "default" | "danger" | "warn";
};

export function MessageArea() {
  const visible = useVisibleMessages();
  const scoped = useScopedMessages();

  const connections = useApp((s) => s.connections);
  const runtimes = useApp((s) => s.runtimes);
  const categories = useApp((s) => s.categories);
  const subscriptionErrors = useApp((s) => s.subscriptionErrors);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const topicFilter = useApp((s) => s.topicFilter);
  const categoryMode = useApp((s) => s.categoryMode);
  const categoryIds = useApp((s) => s.categoryIds);
  const keyword = useApp((s) => s.keyword);
  const paused = useApp((s) => s.paused);
  const pausedCount = useApp((s) => s.pausedCount);
  const resuming = useApp((s) => s.resuming);
  const syncing = useApp((s) => s.syncing);
  const messagesStatus = useApp((s) => s.messagesStatus);
  const messagesError = useApp((s) => s.messagesError);
  const selectedMessageId = useApp((s) => s.selectedMessageId);
  const limit = useApp((s) => s.preferences.messageLimitPerConnection);

  /* ---------- 自动跟随 / 回到最新 ---------- */

  const [follow, setFollow] = useState(true);
  const [unseenBaseline, setUnseenBaseline] = useState(0);

  const filterSignature = useMemo(
    () =>
      [
        connectionFilter ?? "all",
        topicFilter ? topicFilterKey(topicFilter) : "all",
        categoryMode,
        categoryIds.join(","),
        keyword.trim().toLowerCase(),
      ].join("|"),
    [connectionFilter, topicFilter, categoryMode, categoryIds, keyword],
  );

  // 筛选条件变化后回到最新并重置未读计数
  useEffect(() => {
    setFollow(true);
    setUnseenBaseline(0);
  }, [filterSignature]);

  const unseenCount = useMemo(
    () => (follow ? 0 : countUnseenMessages(visible, unseenBaseline)),
    [follow, visible, unseenBaseline],
  );

  const handleLeaveBottom = (maxId: number) => {
    setFollow(false);
    setUnseenBaseline(maxId);
  };
  const handleReachBottom = () => {
    setFollow(true);
    setUnseenBaseline(0);
  };
  const handleReturnToLatest = () => {
    setFollow(true);
    setUnseenBaseline(0);
  };

  // 选中项不在当前可见结果中（筛选变化 / 被淘汰 / 被清空）→ 关闭详情并清除选中
  useEffect(() => {
    if (selectedMessageId == null) return;
    if (!visible.some((m) => m.id === selectedMessageId)) {
      useApp.getState().selectMessage(null);
    }
  }, [visible, selectedMessageId]);

  const navigateSelection = (delta: number) => {
    if (visible.length === 0) return;
    const currentIndex =
      selectedMessageId == null
        ? -1
        : visible.findIndex((m) => m.id === selectedMessageId);
    let next: number;
    if (currentIndex < 0) next = delta > 0 ? 0 : visible.length - 1;
    else next = Math.min(visible.length - 1, Math.max(0, currentIndex + delta));
    const target = visible[next];
    if (target && target.id !== selectedMessageId) {
      useApp.getState().selectMessage(target.id, true);
    }
  };

  /* ---------- 范围派生 ---------- */

  const activeConnection =
    connectionFilter === null
      ? null
      : connections.find((c) => c.id === connectionFilter) ?? null;
  const scopeConnections = activeConnection ? [activeConnection] : connections;
  const connectedCount = connections.filter(
    (c) => runtimes[c.id]?.status === "connected",
  ).length;
  const scopeConnected = scopeConnections.filter(
    (c) => runtimes[c.id]?.status === "connected",
  );
  const scopeConnecting = scopeConnections.filter(
    (c) => runtimes[c.id]?.status === "connecting",
  );
  const scopeReconnecting = scopeConnections.filter(
    (c) => runtimes[c.id]?.status === "reconnecting",
  );
  const scopeDisconnected = scopeConnections.filter((c) => {
    const rt = runtimes[c.id];
    return !rt || rt.status === "disconnected";
  });
  const scopeErrored = scopeConnections.filter((c) => {
    const rt = runtimes[c.id];
    return Boolean(rt?.error) && rt.status !== "connected";
  });
  const scopeSubErrors = scopeConnections.flatMap((c) =>
    (subscriptionErrors[c.id] ?? []).map((err) => ({ conn: c, err })),
  );

  const title = activeConnection
    ? activeConnection.name || "未命名服务"
    : "全部服务";
  const singleRuntime = activeConnection ? runtimes[activeConnection.id] : undefined;

  const connectAllDisconnected = () => {
    const store = useApp.getState();
    for (const conn of store.connections) {
      const rt = store.runtimes[conn.id];
      if (!rt || rt.status === "disconnected") void store.connectConnection(conn.id);
    }
  };

  /* ---------- 空状态 ---------- */

  const singleEmptySpec = (
    conn: ConnectionRecord,
    rt: ConnectionRuntime | undefined,
  ): EmptySpec => {
    const eff = effectiveStatus(rt);
    const name = conn.name || "未命名服务";
    const endpoint = `${conn.host}:${conn.port}${conn.tls ? " · TLS" : ""}`;
    const openEdit = () => useApp.getState().openConnectionDialog(conn.id);

    switch (eff) {
      case "connecting":
        return {
          icon: <Loader2 className="size-5 animate-spin" />,
          title: `正在连接「${name}」…`,
          description: `正在连接 ${endpoint}。连接成功后会自动订阅已保存的 topic，报文会实时显示在这里。`,
          actions: [
            {
              label: "取消连接",
              icon: <X className="size-3.5" />,
              onClick: () => void useApp.getState().disconnectConnection(conn.id),
            },
          ],
        };
      case "reconnecting":
        return {
          tone: "warn",
          icon: <Loader2 className="size-5 animate-spin" />,
          title: `「${name}」连接中断，正在重连…`,
          description: `${rt?.error ?? "连接已中断。"}\n\n自动重连从 1 秒开始逐次翻倍（封顶 30 秒），连接成功后会自动重新订阅。`,
          actions: [
            {
              label: "停止重连",
              icon: <X className="size-3.5" />,
              onClick: () => void useApp.getState().disconnectConnection(conn.id),
            },
            { label: "编辑服务", icon: <Pencil className="size-3.5" />, onClick: openEdit },
          ],
        };
      case "error":
        return {
          tone: "danger",
          icon: <WifiOff className="size-5" />,
          title: `无法连接到「${name}」`,
          description: `${rt?.error ?? "连接失败。"}\n\n请检查 host、端口、TLS 与网络后重试；连接参数可在「编辑服务」中修改。`,
          actions: [
            {
              label: "重试连接",
              variant: "default",
              icon: <RefreshCw className="size-3.5" />,
              onClick: () => void useApp.getState().connectConnection(conn.id),
            },
            { label: "编辑服务", icon: <Pencil className="size-3.5" />, onClick: openEdit },
          ],
        };
      case "disconnected":
        return {
          icon: <Plug className="size-5" />,
          title: `「${name}」尚未连接`,
          description: `连接 ${endpoint} 后，订阅的 topic 报文会实时显示在这里。`,
          actions: [
            {
              label: "连接服务",
              variant: "default",
              icon: <Plug className="size-3.5" />,
              onClick: () => void useApp.getState().connectConnection(conn.id),
            },
            { label: "编辑订阅", icon: <Pencil className="size-3.5" />, onClick: openEdit },
          ],
        };
      default: {
        const subs = conn.subscriptions;
        return {
          icon: <RadioTower className="size-5" />,
          title: "已连接，等待新报文",
          description:
            subs.length === 0
              ? `「${name}」已连接，但还没有配置订阅。编辑服务添加 topic 订阅后，发布到对应 topic 的报文会实时显示在这里。`
              : `「${name}」已连接，正在监听 ${subs.length} 个订阅。向这些 topic 发布消息后会实时显示在这里。`,
          extra:
            subs.length > 0 ? (
              <div className="mt-3 flex max-w-[460px] flex-wrap justify-center gap-1.5">
                {subs.map((sub) => (
                  <span
                    key={sub.filter}
                    className="inline-flex items-center gap-1 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                  >
                    {sub.filter}
                    <span className="text-faint">QoS {sub.qos}</span>
                  </span>
                ))}
              </div>
            ) : undefined,
          actions: [
            { label: "编辑订阅", icon: <Pencil className="size-3.5" />, onClick: openEdit },
          ],
        };
      }
    }
  };

  const buildEmptySpec = (): EmptySpec => {
    if (paused && pausedCount > 0) {
      return {
        tone: "warn",
        icon: <Pause className="size-5" />,
        title: "列表已暂停",
        description: `暂停期间新增 ${formatNumber(pausedCount)} 条可恢复的新报文（每连接上限内），列表保持冻结。恢复后会重新获取快照并补齐暂停期间的报文。`,
        actions: [
          {
            label: resuming ? "正在同步…" : "恢复并同步",
            variant: "default",
            icon: resuming ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Play className="size-3.5" />
            ),
            disabled: resuming,
            onClick: () => void useApp.getState().resumeFeed(),
          },
        ],
      };
    }

    if (scoped.length === 0) {
      if (activeConnection) {
        return singleEmptySpec(activeConnection, singleRuntime);
      }
      const connectedNames = scopeConnected.map((c) => c.name || "未命名服务");
      if (scopeConnected.length === 0) {
        if (scopeReconnecting.length > 0) {
          return {
            tone: "warn",
            icon: <Loader2 className="size-5 animate-spin" />,
            title: "服务连接中断，正在重连…",
            description: `「${scopeReconnecting
              .map((c) => c.name || "未命名服务")
              .join("」「")}」正在自动重连。\n重连会按退避策略重试；详情见上方提示，也可在左侧单独停止重连。`,
            actions: [
              ...(scopeDisconnected.length > 0
                ? [
                    {
                      label: "连接其余服务",
                      variant: "default" as const,
                      icon: <Plug className="size-3.5" />,
                      onClick: connectAllDisconnected,
                    },
                  ]
                : []),
              {
                label: "停止全部重连",
                icon: <X className="size-3.5" />,
                onClick: () => {
                  for (const conn of scopeReconnecting) {
                    void useApp.getState().disconnectConnection(conn.id);
                  }
                },
              },
            ],
          };
        }
        if (scopeConnecting.length > 0) {
          return {
            icon: <Loader2 className="size-5 animate-spin" />,
            title: "正在连接服务…",
            description: `「${scopeConnecting
              .map((c) => c.name || "未命名服务")
              .join("」「")}」正在连接。连接成功并收到报文后会实时显示在这里。`,
            actions: [
              {
                label: "取消连接",
                icon: <X className="size-3.5" />,
                onClick: () => {
                  for (const conn of scopeConnecting) {
                    void useApp.getState().disconnectConnection(conn.id);
                  }
                },
              },
            ],
          };
        }
        return {
          icon: <Plug className="size-5" />,
          title: "还没有已连接的服务",
          description:
            scopeErrored.length > 0
              ? "部分服务连接失败，详情见上方提示。连接服务并订阅 topic 后，报文会实时显示在这里。"
              : "当前没有已连接的服务。连接服务并订阅 topic 后，报文会实时显示在这里。",
          actions: [
            {
              label: "连接全部服务",
              variant: "default",
              icon: <Plug className="size-3.5" />,
              onClick: connectAllDisconnected,
            },
            {
              label: "添加服务",
              icon: <Plus className="size-3.5" />,
              onClick: () => useApp.getState().openConnectionDialog(null),
            },
          ],
        };
      }
      return {
        icon: <RadioTower className="size-5" />,
        title: "已连接，等待新报文",
        description: `${connectedNames
          .map((n) => `「${n}」`)
          .join("、")} 正在监听。向已订阅的 topic 发布消息后会实时显示在这里。`,
        actions:
          scopeDisconnected.length > 0
            ? [
                {
                  label: "连接其余服务",
                  icon: <Plug className="size-3.5" />,
                  onClick: connectAllDisconnected,
                },
              ]
            : [],
      };
    }

    // 有报文但被当前筛选条件全部过滤掉
    const chips: string[] = [];
    if (connectionFilter !== null) {
      chips.push(`连接：${activeConnection?.name ?? connectionFilter}`);
    }
    if (topicFilter) chips.push(`topic：${topicFilterToText(topicFilter)}`);
    if (categoryMode === "uncategorized") {
      chips.push("分类：未分类");
    } else if (categoryMode === "custom") {
      const names = categoryIds
        .map((id) => categories.find((c) => c.id === id)?.name)
        .filter((n): n is string => Boolean(n));
      chips.push(`分类：${names.length > 0 ? names.join("、") : "无"}`);
    }
    const kw = keyword.trim();
    if (kw.length > 0) chips.push(`关键字：“${kw}”`);

    const actions: EmptyAction[] = [
      {
        label: "清除全部筛选",
        icon: <RotateCcw className="size-3.5" />,
        onClick: () => useApp.getState().resetAllFilters(),
      },
    ];
    if (activeConnection) {
      actions.push({
        label: "保留当前服务并清除筛选",
        onClick: () => {
          const store = useApp.getState();
          store.setTopicFilter(null);
          store.setCategoryMode("all");
          store.setKeywordInput("");
          store.applyKeyword("");
        },
      });
    }

    return {
      icon: <ListFilter className="size-5" />,
      title: "没有符合条件的报文",
      description:
        "当前筛选条件叠加后没有匹配结果。可以调整关键字、分类或 topic，或清除筛选查看全部报文。",
      extra:
        chips.length > 0 ? (
          <div className="mt-3 flex max-w-[480px] flex-wrap items-center justify-center gap-1.5">
            {chips.map((chip) => (
              <span
                key={chip}
                className="max-w-full truncate rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                title={chip}
              >
                {chip}
              </span>
            ))}
          </div>
        ) : undefined,
      actions,
    };
  };

  /* ---------- 正文 ---------- */

  let body: ReactNode;
  if (messagesStatus === "loading") {
    body = (
      <MessageEmptyState
        icon={<Loader2 className="size-5 animate-spin" />}
        title="正在载入报文…"
        description="正在从后端缓冲恢复本次运行期间的报文。"
      />
    );
  } else if (messagesStatus === "error") {
    body = (
      <MessageEmptyState
        tone="danger"
        icon={<AlertTriangle className="size-5" />}
        title="报文载入失败"
        description={
          <>
            无法从后端取得报文快照：
            <span className="break-words text-foreground/80">
              {messagesError ?? "未知错误"}
            </span>
          </>
        }
        actions={[
          {
            label: "重试载入",
            variant: "default",
            icon: <RefreshCw className="size-3.5" />,
            onClick: () => void useApp.getState().retryMessages(),
          },
        ]}
      />
    );
  } else if (connections.length === 0) {
    body = (
      <MessageEmptyState
        icon={<RadioTower className="size-5" />}
        title="开始监听你的 MQTT 服务"
        description="添加并连接一个 MQTT 服务，订阅 topic 后，报文会实时出现在这里。支持多个服务并行监听，并可用 topic 树、分类与关键字叠加筛选。"
        extra={
          <div className="mt-4 flex flex-wrap items-center justify-center gap-x-2 gap-y-1.5 text-[10.5px] text-faint">
            <span className="inline-flex items-center gap-1.5">
              <span className="flex size-4 items-center justify-center rounded-full bg-surface-3 text-[9px] font-semibold text-muted-foreground">
                1
              </span>
              添加并连接服务
            </span>
            <ChevronRight className="size-3 opacity-70" />
            <span className="inline-flex items-center gap-1.5">
              <span className="flex size-4 items-center justify-center rounded-full bg-surface-3 text-[9px] font-semibold text-muted-foreground">
                2
              </span>
              配置订阅
            </span>
            <ChevronRight className="size-3 opacity-70" />
            <span className="inline-flex items-center gap-1.5">
              <span className="flex size-4 items-center justify-center rounded-full bg-surface-3 text-[9px] font-semibold text-muted-foreground">
                3
              </span>
              按 topic / 分类 / 关键字筛选
            </span>
          </div>
        }
        actions={[
          {
            label: "添加第一个服务",
            variant: "default",
            icon: <Plus className="size-3.5" />,
            onClick: () => useApp.getState().openConnectionDialog(null),
          },
          {
            label: "新建分类",
            icon: <Tags className="size-3.5" />,
            onClick: () => useApp.getState().openCategoriesDialog({ createNew: true }),
          },
        ]}
      />
    );
  } else if (visible.length > 0) {
    body = (
      <MessageTable
        visible={visible}
        filterSignature={filterSignature}
        follow={follow}
        unseenCount={unseenCount}
        onLeaveBottom={handleLeaveBottom}
        onReachBottom={handleReachBottom}
        onReturnToLatest={handleReturnToLatest}
      />
    );
  } else {
    const spec = buildEmptySpec();
    body = <MessageEmptyState {...spec} />;
  }

  return (
    <section aria-label="报文" className="flex min-w-0 flex-1 flex-col bg-panel">
      {/* 头部：范围标题 + 摘要 */}
      <header className="flex shrink-0 flex-col gap-1 border-b border-border bg-panel px-4 pb-2.5 pt-3">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
            {title}
          </h1>
          {activeConnection ? (
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-[2px] text-[10.5px] font-medium",
                STATUS_TEXT_CLASS[effectiveStatus(singleRuntime)],
              )}
              title={singleRuntime?.error ?? undefined}
            >
              <StatusDot runtime={singleRuntime} size="sm" />
              {statusLabel(singleRuntime)}
            </span>
          ) : connections.length > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-2 px-2 py-[2px] text-[10.5px] text-muted-foreground">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 rounded-full",
                  connectedCount > 0
                    ? "bg-[var(--status-connected)]"
                    : "bg-[var(--status-offline)]",
                )}
              />
              {connectedCount} / {connections.length} 已连接
            </span>
          ) : null}

          <div className="flex-1" />

          {(syncing || resuming) && (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              {resuming ? "正在同步暂停期间的报文…" : "同步中…"}
            </span>
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-muted-foreground">
          <span className="tabular-nums">
            {activeConnection
              ? `显示 ${formatNumber(visible.length)} / ${formatNumber(scoped.length)} 条报文`
              : `显示 ${formatNumber(visible.length)} / ${formatNumber(scoped.length)} 条报文 · ${connections.length} 个服务`}
          </span>
          {topicFilter && (
            <span className="inline-flex min-w-0 items-center gap-1 rounded border border-primary-border bg-primary-soft px-1.5 py-px text-[10px] text-primary">
              <Hash className="size-2.5 shrink-0" />
              <span
                className="max-w-[220px] truncate font-mono"
                title={`当前 topic 筛选：${topicFilterToText(topicFilter)}`}
              >
                {topicFilterToText(topicFilter)}
              </span>
              <button
                type="button"
                aria-label="清除 topic 筛选"
                onClick={() => useApp.getState().setTopicFilter(null)}
                className="-mr-0.5 inline-flex size-3.5 items-center justify-center rounded outline-none transition-colors hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring/45"
              >
                <X className="size-2.5" />
              </button>
            </span>
          )}
        </div>
      </header>

      {/* 连接 / 订阅 / 同步异常提示 */}
      {scopeErrored.map((conn) => {
        const rt = runtimes[conn.id];
        if (!rt) return null;
        const eff = effectiveStatus(rt);
        const name = conn.name || "未命名服务";
        if (eff === "reconnecting") {
          return (
            <div
              key={`err-${conn.id}`}
              className="flex shrink-0 items-start gap-2 border-b border-warn-border bg-warn-soft px-4 py-1.5 text-[11.5px] text-warn"
            >
              <Loader2 className="mt-[2px] size-3.5 shrink-0 animate-spin" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  「{name}」连接中断，正在重连
                  {rt.retryInMs != null
                    ? `（约 ${Math.max(1, Math.round(rt.retryInMs / 1000))} 秒后重试）`
                    : "…"}
                </p>
                {rt.error && (
                  <p className="mt-0.5 text-[10.5px] leading-relaxed break-words whitespace-pre-wrap opacity-85">
                    {rt.error}
                  </p>
                )}
              </div>
              <AlertAction onClick={() => void useApp.getState().disconnectConnection(conn.id)}>
                停止重连
              </AlertAction>
              <AlertAction onClick={() => useApp.getState().openConnectionDialog(conn.id)}>
                编辑服务
              </AlertAction>
            </div>
          );
        }
        return (
          <div
            key={`err-${conn.id}`}
            className="flex shrink-0 items-start gap-2 border-b border-destructive-border bg-destructive-soft px-4 py-1.5 text-[11.5px] text-destructive"
          >
            <AlertTriangle className="mt-[2px] size-3.5 shrink-0" />
            <div className="min-w-0 flex-1 break-words whitespace-pre-wrap select-text">
              <span className="font-medium">「{name}」连接失败：</span>
              {rt.error}
            </div>
            <AlertAction onClick={() => void useApp.getState().connectConnection(conn.id)}>
              重试连接
            </AlertAction>
            <AlertAction onClick={() => useApp.getState().openConnectionDialog(conn.id)}>
              编辑服务
            </AlertAction>
          </div>
        );
      })}

      {scopeSubErrors.map(({ conn, err }) => (
        <div
          key={`sub-${conn.id}-${err.filter}`}
          className="flex shrink-0 items-start gap-2 border-b border-warn-border bg-warn-soft px-4 py-1.5 text-[11.5px] text-warn"
        >
          <AlertTriangle className="mt-[2px] size-3.5 shrink-0" />
          <div className="min-w-0 flex-1 break-words">
            <span className="font-medium">订阅未生效</span>
            <span> · {conn.name || "未命名服务"} · </span>
            <span className="font-mono">{err.filter}</span>
            <span>：{err.error}</span>
          </div>
          <AlertAction onClick={() => useApp.getState().openConnectionDialog(conn.id)}>
            编辑订阅
          </AlertAction>
          <button
            type="button"
            aria-label={`忽略订阅错误：${err.filter}`}
            onClick={() => useApp.getState().dismissSubscriptionError(conn.id, err.filter)}
            className="inline-flex size-5 shrink-0 items-center justify-center self-center rounded outline-none transition-colors hover:bg-warn/10 focus-visible:ring-2 focus-visible:ring-ring/45"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}

      {messagesStatus === "ready" && messagesError && (
        <div className="flex shrink-0 items-start gap-2 border-b border-destructive-border bg-destructive-soft px-4 py-1.5 text-[11.5px] text-destructive">
          <AlertTriangle className="mt-[2px] size-3.5 shrink-0" />
          <div className="min-w-0 flex-1 break-words">
            <span className="font-medium">报文同步失败：</span>
            {messagesError}
            <span className="opacity-80">（当前显示的是上一次同步结果）</span>
          </div>
          <AlertAction onClick={() => void useApp.getState().retryMessages()}>
            重新同步
          </AlertAction>
        </div>
      )}

      {/* 工具栏 + 分类筛选 */}
      <div className="shrink-0 border-b border-border bg-panel">
        <MessageToolbar visibleCount={visible.length} scopedCount={scoped.length} />
        <CategoryStrip />
      </div>

      {/* 暂停提示条 */}
      {paused && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-warn-border bg-warn-soft px-4 py-1.5 text-[11.5px] text-warn">
          <Pause className="size-3.5 shrink-0" />
          <span className="font-medium">已暂停</span>
          <span>
            列表已冻结，后台仍在接收；暂停期间{" "}
            <span className="font-semibold tabular-nums">{formatNumber(pausedCount)}</span> 条。
          </span>
          <div className="flex-1" />
          <Button
            size="xs"
            variant="outline"
            className="h-6 border-warn-border bg-surface text-warn hover:bg-warn-soft hover:text-warn"
            onClick={() => void useApp.getState().resumeFeed()}
            disabled={resuming}
          >
            {resuming ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Play className="size-3" />
            )}
            {resuming ? "正在同步…" : "恢复并同步"}
          </Button>
        </div>
      )}

      {/* 主体：虚拟表格 / 空状态 */}
      <div className="flex min-h-0 flex-1 flex-col">{body}</div>

      {/* 底部状态栏 */}
      <footer className="flex h-7 shrink-0 items-center gap-3 border-t border-border bg-statusbar px-3 text-[10.5px] text-muted-foreground">
        {messagesStatus === "loading" ? (
          <span className="flex items-center gap-1.5">
            <Loader2 className="size-3 animate-spin" />
            正在载入报文…
          </span>
        ) : paused ? (
          <span className="flex items-center gap-1.5 font-medium text-warn">
            <Pause className="size-3" />
            已暂停 · 暂停期间 {formatNumber(pausedCount)} 条
          </span>
        ) : follow ? (
          <span className="flex items-center gap-1.5">
            <ArrowDownToLine className="size-3" />
            自动跟随最新
          </span>
        ) : (
          <span className="flex items-center gap-1.5">
            <ArrowUp className="size-3" />
            {unseenCount > 0
              ? `已向上滚动 · ${formatNumber(unseenCount)} 条新报文未跟随`
              : "已向上滚动 · 未跟随新报文"}
          </span>
        )}
        <span className="flex-1" />
        {keyword.trim().length > 0 && (
          <span className="hidden max-w-[200px] truncate text-faint sm:inline">
            关键字：“{keyword.trim()}”
          </span>
        )}
        <span className="tabular-nums">
          显示 {formatNumber(visible.length)} / {formatNumber(scoped.length)} 条
        </span>
        <span className="text-faint" aria-hidden="true">
          ·
        </span>
        <span className="tabular-nums">每连接上限 {formatNumber(limit)} 条</span>
      </footer>

      <MessageDetailSheet onNavigate={navigateSelection} />
    </section>
  );
}

function AlertAction({
  onClick,
  children,
}: {
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 self-center rounded px-1 py-[2px] text-[10.5px] font-medium underline-offset-2 outline-none transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/45"
    >
      {children}
    </button>
  );
}
