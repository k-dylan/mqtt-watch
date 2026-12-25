import { useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { BrandMark } from "@/components/BrandMark";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";

export function BootScreen({ state }: { state: "loading" | "error" }) {
  const t = useT();
  const bootError = useApp((s) => s.bootError);
  const [busy, setBusy] = useState(false);

  const retry = async () => {
    if (busy) return;
    setBusy(true);
    await useApp.getState().retryBoot();
    setBusy(false);
  };

  if (state === "loading") {
    return (
      <div className="flex h-full flex-1 flex-col items-center justify-center gap-3 bg-background">
        <BrandMark className="size-11" />
        <div className="text-center">
          <p className="text-14 font-semibold tracking-tight text-foreground">
            MQTT Watch
          </p>
          <p className="mt-1 flex items-center justify-center gap-1.5 text-11-5 text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            {t("正在载入服务、分类与偏好…")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-1 items-center justify-center overflow-y-auto bg-background p-8">
      <div className="w-full max-w-[460px] rounded-xl border border-border bg-surface p-6 text-center shadow-[0_24px_64px_-24px_rgba(8,22,18,0.3)]">
        <BrandMark className="mx-auto size-10" />
        <h1 className="mt-4 text-15 font-semibold tracking-tight text-foreground">
          {t("无法载入 MQTT Watch")}
        </h1>
        <p className="mt-2 break-words rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-left text-11-5 leading-relaxed text-destructive select-text">
          {bootError ?? t("未知错误")}
        </p>
        <p className="mt-3 text-11 leading-relaxed text-muted-foreground">
          {t("请确认应用后端已就绪后重试；如果问题持续，请重新启动应用。")}
        </p>
        {import.meta.env.DEV && (
          <p className="mt-1.5 text-10-5 leading-relaxed text-faint">
            {t("开发走查：在普通浏览器中打开时，可在地址后加")}{" "}
            <code className="font-mono">?mock=1</code>{" "}
            {t("使用内存演示数据（不影响 Tauri 下的真实 IPC）。")}
          </p>
        )}
        <Button className="mt-4" size="sm" onClick={() => void retry()} disabled={busy}>
          {busy ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          {t("重试")}
        </Button>
      </div>
    </div>
  );
}
