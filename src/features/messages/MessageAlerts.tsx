import type { ReactNode } from "react";
import { AlertTriangle, Loader2, Pause, Play, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { effectiveStatus, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { useMessageScope } from "./useMessageScope";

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
      className="shrink-0 self-center rounded px-1 py-[2px] text-10-5 font-medium underline-offset-2 outline-none transition-colors hover:underline focus-visible:ring-2 focus-visible:ring-ring/45"
    >
      {children}
    </button>
  );
}

/** 告警条通用外壳：左侧图标 + 可换行内容 + 右侧操作。 */
function AlertBanner({
  tone,
  icon,
  contentClassName,
  children,
  actions,
}: {
  tone: "warn" | "danger";
  icon: ReactNode;
  contentClassName?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-start gap-2 border-b px-4 py-1.5 text-11-5",
        tone === "warn"
          ? "border-warn-border bg-warn-soft text-warn"
          : "border-destructive-border bg-destructive-soft text-destructive",
      )}
    >
      <span className="mt-[2px] shrink-0">{icon}</span>
      <div className={cn("min-w-0 flex-1 break-words", contentClassName)}>{children}</div>
      {actions}
    </div>
  );
}

/** 连接 / 订阅 / 同步异常提示（4 类告警共用 AlertBanner）。 */
export function MessageAlerts() {
  const t = useT();
  const { runtimes, errored, subErrors } = useMessageScope();
  const messagesStatus = useApp((s) => s.messagesStatus);
  const messagesError = useApp((s) => s.messagesError);

  return (
    <>
      {errored.map((conn) => {
        const rt = runtimes[conn.id];
        if (!rt) return null;
        const eff = effectiveStatus(rt);
        const name = conn.name || t("未命名服务");
        if (eff === "reconnecting") {
          return (
            <AlertBanner
              key={`err-${conn.id}`}
              tone="warn"
              icon={<Loader2 className="size-3.5 shrink-0 animate-spin" />}
              actions={
                <>
                  <AlertAction
                    onClick={() => void useApp.getState().disconnectConnection(conn.id)}
                  >
                    {t("停止重连")}
                  </AlertAction>
                  <AlertAction onClick={() => useApp.getState().openConnectionDialog(conn.id)}>
                    {t("编辑服务")}
                  </AlertAction>
                </>
              }
            >
              <p className="font-medium">
                {t("「{name}」连接中断，正在重连", { name })}
                {rt.retryInMs != null
                  ? t("（约 {seconds} 秒后重试）", {
                      seconds: Math.max(1, Math.round(rt.retryInMs / 1000)),
                    })
                  : "…"}
              </p>
              {rt.error && (
                <p className="mt-0.5 text-10-5 leading-relaxed break-words whitespace-pre-wrap opacity-85">
                  {rt.error}
                </p>
              )}
            </AlertBanner>
          );
        }
        return (
          <AlertBanner
            key={`err-${conn.id}`}
            tone="danger"
            icon={<AlertTriangle className="size-3.5 shrink-0" />}
            contentClassName="whitespace-pre-wrap select-text"
            actions={
              <>
                <AlertAction
                  onClick={() => void useApp.getState().connectConnection(conn.id)}
                >
                  {t("重试连接")}
                </AlertAction>
                <AlertAction onClick={() => useApp.getState().openConnectionDialog(conn.id)}>
                  {t("编辑服务")}
                </AlertAction>
              </>
            }
          >
            <span className="font-medium">
              {t("「{name}」连接失败：", { name })}
            </span>
            {rt.error}
          </AlertBanner>
        );
      })}

      {subErrors.map(({ conn, err }) => (
        <AlertBanner
          key={`sub-${conn.id}-${err.filter}`}
          tone="warn"
          icon={<AlertTriangle className="size-3.5 shrink-0" />}
          actions={
            <>
              <AlertAction onClick={() => useApp.getState().openConnectionDialog(conn.id)}>
                {t("编辑订阅")}
              </AlertAction>
              <button
                type="button"
                aria-label={t("忽略订阅错误：{filter}", { filter: err.filter })}
                onClick={() =>
                  useApp.getState().dismissSubscriptionError(conn.id, err.filter)
                }
                className="inline-flex size-5 shrink-0 items-center justify-center self-center rounded outline-none transition-colors hover:bg-warn/10 focus-visible:ring-2 focus-visible:ring-ring/45"
              >
                <X className="size-3.5" />
              </button>
            </>
          }
        >
          <span className="font-medium">{t("订阅未生效")}</span>
          <span> · {conn.name || t("未命名服务")} · </span>
          <span className="font-mono">{err.filter}</span>
          <span>{t("：{error}", { error: err.error })}</span>
        </AlertBanner>
      ))}

      {messagesStatus === "ready" && messagesError && (
        <AlertBanner
          tone="danger"
          icon={<AlertTriangle className="size-3.5 shrink-0" />}
          actions={
            <AlertAction onClick={() => void useApp.getState().retryMessages()}>
              {t("重新同步")}
            </AlertAction>
          }
        >
          <span className="font-medium">{t("报文同步失败：")}</span>
          {messagesError}
          <span className="opacity-80">{t("（当前显示的是上一次同步结果）")}</span>
        </AlertBanner>
      )}
    </>
  );
}

/** 暂停提示条：冻结说明 + 暂停期间可恢复新报文数 + 恢复按钮。 */
export function MessagePausedBar() {
  const t = useT();
  const paused = useApp((s) => s.paused);
  const pausedCount = useApp((s) => s.pausedCount);
  const resuming = useApp((s) => s.resuming);

  if (!paused) return null;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-warn-border bg-warn-soft px-4 py-1.5 text-11-5 text-warn">
      <Pause className="size-3.5 shrink-0" />
      <span className="font-medium">{t("已暂停")}</span>
      <span>
        {t("列表已冻结，后台仍在接收；暂停期间")}{" "}
        <span className="font-semibold tabular-nums">{formatNumber(pausedCount)}</span>
        {t("条。")}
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
        {resuming ? t("正在同步…") : t("恢复并同步")}
      </Button>
    </div>
  );
}
