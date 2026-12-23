import {
  AlertTriangle,
  ChevronRight,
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
import { useApp } from "@/lib/store";
import { effectiveStatus, formatNumber } from "@/lib/format";
import { topicFilterToText } from "@/lib/topic-filter";
import type { ConnectionRecord, ConnectionRuntime } from "@/lib/types";
import {
  MessageEmptyState,
  type EmptyAction,
  type EmptySpec,
} from "./MessageEmptyState";
import { useMessageScope } from "./useMessageScope";

/**
 * 报文区空状态（含载入中 / 载入失败 / 尚无服务 / 各种「没有报文」场景）。
 * 有可见报文时由 MessageArea 渲染 MessageTable；其余情况都落到这里。
 */
export function MessageEmptyArea({ scopedCount }: { scopedCount: number }) {
  const {
    connections,
    runtimes,
    activeConnection,
    connectionFilter,
    groups,
    errored,
  } = useMessageScope();
  const categories = useApp((s) => s.categories);
  const topicFilter = useApp((s) => s.topicFilter);
  const categoryMode = useApp((s) => s.categoryMode);
  const categoryIds = useApp((s) => s.categoryIds);
  const keyword = useApp((s) => s.keyword);
  const paused = useApp((s) => s.paused);
  const pausedCount = useApp((s) => s.pausedCount);
  const resuming = useApp((s) => s.resuming);
  const messagesStatus = useApp((s) => s.messagesStatus);
  const messagesError = useApp((s) => s.messagesError);

  const singleRuntime: ConnectionRuntime | undefined = activeConnection
    ? runtimes[activeConnection.id]
    : undefined;
  const scopeConnected = groups.connected;
  const scopeConnecting = groups.connecting;
  const scopeReconnecting = groups.reconnecting;
  const scopeDisconnected = groups.disconnected;

  const connectAllDisconnected = () => {
    const store = useApp.getState();
    for (const conn of store.connections) {
      const rt = store.runtimes[conn.id];
      if (!rt || rt.status === "disconnected") void store.connectConnection(conn.id);
    }
  };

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

    if (scopedCount === 0) {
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
            errored.length > 0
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

  if (messagesStatus === "loading") {
    return (
      <MessageEmptyState
        icon={<Loader2 className="size-5 animate-spin" />}
        title="正在载入报文…"
        description="正在从后端缓冲恢复本次运行期间的报文。"
      />
    );
  }
  if (messagesStatus === "error") {
    return (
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
  }
  if (connections.length === 0) {
    return (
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
  }
  return <MessageEmptyState {...buildEmptySpec()} />;
}
