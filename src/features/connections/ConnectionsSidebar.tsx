import {
  AlertTriangle,
  Layers,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plug,
  Plus,
  Server,
  Tags,
  Unplug,
} from "lucide-react";
import { Hint } from "@/components/simple-tooltip";
import { StatusDot } from "@/components/StatusDot";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import {
  connectionHasError,
  effectiveStatus,
  formatNumber,
  groupConnectionsByRuntime,
  statusLabel,
  STATUS_TEXT_CLASS,
} from "@/lib/format";
import { cn, initialOf } from "@/lib/utils";
import type { ConnectionRecord } from "@/lib/types";

const iconActionClass =
  "inline-flex size-6 items-center justify-center rounded-[5px] text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45";

export function ConnectionsSidebar() {
  const collapsed = useApp((s) => s.sidebarCollapsed);
  return (
    <aside
      aria-label="服务"
      className={cn(
        "flex shrink-0 flex-col border-r border-border bg-sidebar transition-[width] duration-200 ease-out",
        collapsed ? "w-[52px]" : "w-[232px]",
      )}
    >
      {collapsed ? <CollapsedSidebar /> : <ExpandedSidebar />}
    </aside>
  );
}

/* ------------------------------ 展开态 ------------------------------ */

function ExpandedSidebar() {
  const connections = useApp((s) => s.connections);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const runtimes = useApp((s) => s.runtimes);
  const categories = useApp((s) => s.categories);
  const messageCount = useApp((s) => s.messages.length);

  const connectionGroups = groupConnectionsByRuntime(connections, runtimes);
  const connected = connectionGroups.connected.length;
  const reconnecting = connectionGroups.reconnecting.length;
  const summaryParts = [
    `${connections.length} 个服务`,
    `${connected} 已连接`,
    ...(reconnecting > 0 ? [`${reconnecting} 重连中`] : []),
    `${formatNumber(messageCount)} 条`,
  ];
  const summary = summaryParts.join(" · ");

  return (
    <>
      <div className="flex h-10 shrink-0 items-center justify-between gap-1 px-2.5 pt-1">
        <div className="flex items-baseline gap-1.5">
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
            服务
          </h2>
          <span className="text-[10px] tabular-nums text-faint">{connections.length}</span>
        </div>
        <div className="flex items-center gap-0.5">
          <Hint label="添加服务">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="添加服务"
              onClick={() => useApp.getState().openConnectionDialog(null)}
            >
              <Plus className="size-3.5" />
            </Button>
          </Hint>
          <Hint label="收起服务栏">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="收起服务栏"
              onClick={() => useApp.getState().setSidebarCollapsed(true)}
            >
              <PanelLeftClose className="size-3.5" />
            </Button>
          </Hint>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <button
          type="button"
          aria-pressed={connectionFilter === null}
          onClick={() => useApp.getState().setConnectionFilter(null)}
          className={cn(
            "relative flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
            connectionFilter === null ? "bg-nav-active" : "hover:bg-nav-hover",
          )}
        >
          {connectionFilter === null && (
            <span
              aria-hidden="true"
              className="absolute inset-y-1.5 left-0 w-[2px] rounded-full bg-primary"
            />
          )}
          <Layers
            className={cn(
              "mt-[2px] size-3.5 shrink-0",
              connectionFilter === null ? "text-primary" : "text-muted-foreground",
            )}
          />
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] font-medium leading-4 text-foreground">
              全部服务
            </span>
            <span className="mt-0.5 block truncate text-[10.5px] leading-3.5 text-muted-foreground" title={summary}>
              {summary}
            </span>
          </span>
        </button>

        <div className="my-2 h-px bg-border/70" />

        {connections.length === 0 ? (
          <EmptyServices />
        ) : (
          <div className="flex flex-col gap-0.5">
            {connections.map((conn) => (
              <ServiceRow key={conn.id} conn={conn} />
            ))}
            <button
              type="button"
              onClick={() => useApp.getState().openConnectionDialog(null)}
              className="mt-1 flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] text-muted-foreground outline-none transition-colors hover:bg-nav-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <Plus className="size-3.5" />
              添加服务
            </button>
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-border p-2">
        <button
          type="button"
          onClick={() => useApp.getState().openCategoriesDialog()}
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[11.5px] text-muted-foreground outline-none transition-colors hover:bg-nav-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <Tags className="size-3.5" />
          分类管理
          <span className="ml-auto rounded-full bg-surface-3 px-1.5 py-px text-[10px] tabular-nums text-muted-foreground">
            {categories.length}
          </span>
        </button>
      </div>
    </>
  );
}

function EmptyServices() {
  return (
    <div className="mx-1 mt-2 flex flex-col items-center gap-2 rounded-lg border border-dashed border-border-strong/70 bg-surface/50 px-3 py-5 text-center">
      <span className="flex size-8 items-center justify-center rounded-full bg-surface-3 text-muted-foreground">
        <Server className="size-4" />
      </span>
      <div>
        <p className="text-[11.5px] font-medium text-foreground">还没有保存的服务</p>
        <p className="mt-0.5 text-[10.5px] leading-relaxed text-muted-foreground">
          添加一个 MQTT 服务，连接后即可开始监听。
        </p>
      </div>
      <Button
        size="xs"
        variant="outline"
        onClick={() => useApp.getState().openConnectionDialog(null)}
      >
        <Plus className="size-3" />
        添加服务
      </Button>
    </div>
  );
}

function ServiceRow({ conn }: { conn: ConnectionRecord }) {
  const runtime = useApp((s) => s.runtimes[conn.id]);
  const active = useApp((s) => s.connectionFilter === conn.id);
  const subErrorCount = useApp((s) => s.subscriptionErrors[conn.id]?.length ?? 0);

  const eff = effectiveStatus(runtime);
  const hasError = connectionHasError(runtime);
  const isConnected = runtime?.status === "connected";
  const isBusy = runtime?.status === "connecting" || runtime?.status === "reconnecting";

  const connectLabel = isConnected
    ? "断开连接"
    : isBusy
      ? "停止连接"
      : hasError
        ? "重新连接"
        : "连接";

  const handleConnectToggle = () => {
    const store = useApp.getState();
    if (isConnected || isBusy) void store.disconnectConnection(conn.id);
    else void store.connectConnection(conn.id);
  };

  return (
    <div
      className={cn(
        "group relative rounded-md transition-colors",
        active ? "bg-nav-active" : "hover:bg-nav-hover",
      )}
    >
      {active && (
        <span
          aria-hidden="true"
          className="absolute inset-y-1.5 left-0 w-[2px] rounded-full bg-primary"
        />
      )}
      <div className="flex items-start gap-1 px-2 py-1.5">
        <button
          type="button"
          aria-pressed={active}
          title={hasError ? runtime?.error ?? undefined : undefined}
          onClick={() => useApp.getState().setConnectionFilter(conn.id)}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <span className="mt-[5px] flex size-3 shrink-0 items-center justify-center">
            <StatusDot runtime={runtime} />
          </span>
          <span className="min-w-0 flex-1">
            <span
              className={cn(
                "block truncate text-[12.5px] leading-4",
                active ? "font-medium text-foreground" : "text-foreground/90",
              )}
            >
              {conn.name || "未命名服务"}
            </span>
            <span
              className={cn(
                "mt-0.5 flex min-w-0 items-center gap-1 text-[10.5px] leading-3.5",
                STATUS_TEXT_CLASS[eff],
              )}
            >
              {(eff === "connecting" || eff === "reconnecting") && (
                <Loader2 className="size-2.5 shrink-0 animate-spin" />
              )}
              <span className="truncate">{statusLabel(runtime)}</span>
              {subErrorCount > 0 && (
                <span className="inline-flex shrink-0 items-center gap-0.5 text-[var(--warn)]">
                  <AlertTriangle className="size-2.5" />
                  {subErrorCount} 订阅失败
                </span>
              )}
            </span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          <div
            className={cn(
              "flex items-center transition-opacity",
              active || hasError || subErrorCount > 0
                ? "opacity-100"
                : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
            )}
          >
            <Hint label="编辑服务">
              <button
                type="button"
                aria-label={`编辑服务：${conn.name}`}
                onClick={() => useApp.getState().openConnectionDialog(conn.id)}
                className={iconActionClass}
              >
                <Pencil className="size-3" />
              </button>
            </Hint>
          </div>
          <Hint label={connectLabel}>
            <button
              type="button"
              aria-label={`${connectLabel}：${conn.name}`}
              onClick={handleConnectToggle}
              className={cn(
                iconActionClass,
                isConnected && "text-muted-foreground hover:bg-destructive-soft hover:text-destructive",
              )}
            >
              {isBusy ? (
                <Loader2 className="size-3 animate-spin" />
              ) : isConnected ? (
                <Unplug className="size-3" />
              ) : (
                <Plug className="size-3" />
              )}
            </button>
          </Hint>
        </div>
      </div>

      {active && hasError && runtime?.error && (
        <div className="mx-2 mb-2 rounded-md border border-destructive-border bg-destructive-soft px-2 py-1.5 text-[10.5px] leading-relaxed">
          <div className="flex items-start gap-1.5 text-destructive">
            <AlertTriangle className="mt-[1px] size-3 shrink-0" />
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words select-text">
              {runtime.error}
            </span>
          </div>
          <div className="mt-1.5 flex items-center gap-2.5 pl-[18px]">
            {eff === "disconnected" && (
              <button
                type="button"
                onClick={() => void useApp.getState().connectConnection(conn.id)}
                className="font-medium text-destructive underline-offset-2 hover:underline"
              >
                重试连接
              </button>
            )}
            {eff === "reconnecting" && (
              <button
                type="button"
                onClick={() => void useApp.getState().disconnectConnection(conn.id)}
                className="font-medium text-destructive underline-offset-2 hover:underline"
              >
                停止重连
              </button>
            )}
            {subErrorCount > 0 && (
              <button
                type="button"
                onClick={() => useApp.getState().openConnectionDialog(conn.id)}
                className="font-medium text-destructive underline-offset-2 hover:underline"
              >
                检查订阅
              </button>
            )}
          </div>
        </div>
      )}

      {active && !hasError && subErrorCount > 0 && (
        <div className="mx-2 mb-2 flex items-start gap-1.5 rounded-md border border-warn-border bg-warn-soft px-2 py-1.5 text-[10.5px] leading-relaxed text-warn">
          <AlertTriangle className="mt-[1px] size-3 shrink-0" />
          <span className="min-w-0 flex-1">
            {subErrorCount} 项订阅未生效，详情见右侧提示。
          </span>
          <button
            type="button"
            onClick={() => useApp.getState().openConnectionDialog(conn.id)}
            className="shrink-0 font-medium underline-offset-2 hover:underline"
          >
            检查
          </button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ 收起态 ------------------------------ */

function CollapsedSidebar() {
  const connections = useApp((s) => s.connections);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const runtimes = useApp((s) => s.runtimes);

  return (
    <div className="flex h-full flex-col items-center gap-1 py-2">
      <Hint label="展开服务栏" side="right">
        <button
          type="button"
          aria-label="展开服务栏"
          onClick={() => useApp.getState().setSidebarCollapsed(false)}
          className={iconActionClass}
        >
          <PanelLeftOpen className="size-4" />
        </button>
      </Hint>
      <Hint label="添加服务" side="right">
        <button
          type="button"
          aria-label="添加服务"
          onClick={() => useApp.getState().openConnectionDialog(null)}
          className={iconActionClass}
        >
          <Plus className="size-4" />
        </button>
      </Hint>
      <div className="my-1 h-px w-6 bg-border" aria-hidden="true" />

      <Hint label="全部服务" side="right">
        <button
          type="button"
          aria-label="全部服务"
          aria-pressed={connectionFilter === null}
          onClick={() => useApp.getState().setConnectionFilter(null)}
          className={cn(
            iconActionClass,
            connectionFilter === null && "bg-primary-soft text-primary hover:bg-primary-soft hover:text-primary",
          )}
        >
          <Layers className="size-4" />
        </button>
      </Hint>

      <div className="mt-1 flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto overflow-x-hidden px-1 py-0.5">
        {connections.map((conn) => {
          const runtime = runtimes[conn.id];
          const active = connectionFilter === conn.id;
          return (
            <Hint
              key={conn.id}
              side="right"
              label={
                <span className="block">
                  <span className="block font-medium">{conn.name || "未命名服务"}</span>
                  <span className="block opacity-80">{statusLabel(runtime)}</span>
                  {runtime?.error ? (
                    <span className="mt-0.5 block max-w-[220px] opacity-80">{runtime.error}</span>
                  ) : null}
                </span>
              }
            >
              <button
                type="button"
                aria-label={`${conn.name || "未命名服务"}（${statusLabel(runtime)}）`}
                aria-pressed={active}
                onClick={() => useApp.getState().setConnectionFilter(conn.id)}
                className={cn(
                  "relative flex size-8 shrink-0 items-center justify-center rounded-lg border text-[11px] font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45",
                  active
                    ? "border-primary/50 bg-primary-soft text-primary"
                    : "border-border bg-surface text-muted-foreground hover:border-border-strong hover:text-foreground",
                )}
              >
                {initialOf(conn.name)}
                <span className="absolute -bottom-0.5 -right-0.5 rounded-full bg-sidebar p-[1.5px]">
                  <StatusDot runtime={runtime} size="sm" />
                </span>
              </button>
            </Hint>
          );
        })}
      </div>

      <div className="mt-auto flex flex-col items-center gap-1 border-t border-border pt-2">
        <Hint label="分类管理" side="right">
          <button
            type="button"
            aria-label="分类管理"
            onClick={() => useApp.getState().openCategoriesDialog()}
            className={iconActionClass}
          >
            <Tags className="size-4" />
          </button>
        </Hint>
      </div>
    </div>
  );
}
