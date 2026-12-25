import { useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Info, Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";
import { cn, errorMessage } from "@/lib/utils";

/**
 * 全局二次确认（清空报文 / 删除连接 / 删除分类 / 放弃修改）。
 * 使用 AlertDialog（焦点陷阱 + Esc 关闭）；确认回调可异步，执行期间按钮显示 loading。
 */
export function ConfirmDialog() {
  const t = useT();
  const confirm = useApp((s) => s.confirm);
  const closeConfirm = useApp((s) => s.closeConfirm);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setBusy(false);
  }, [confirm]);

  const open = confirm !== null;

  const handleOpenChange = (next: boolean) => {
    if (!next && !busy) closeConfirm();
  };

  const handleConfirm = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    try {
      await confirm.onConfirm();
    } catch (err) {
      toast.error(t("操作失败"), { description: errorMessage(err) });
    } finally {
      setBusy(false);
      closeConfirm();
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogContent>
        {confirm && (
          <>
            <div className="flex gap-3">
              <div
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-full",
                  confirm.destructive
                    ? "bg-destructive-soft text-destructive"
                    : "bg-primary-soft text-primary",
                )}
              >
                {confirm.destructive ? (
                  <AlertTriangle className="size-4" />
                ) : (
                  <Info className="size-4" />
                )}
              </div>
              <div className="min-w-0 flex-1 pt-0.5">
                <AlertDialogTitle>{confirm.title}</AlertDialogTitle>
                <AlertDialogDescription className="mt-1.5 whitespace-pre-line">
                  {confirm.description}
                </AlertDialogDescription>
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <AlertDialogCancel asChild>
                <Button variant="outline" size="sm" disabled={busy}>
                  {confirm.cancelLabel ?? t("取消")}
                </Button>
              </AlertDialogCancel>
              <AlertDialogAction asChild>
                <Button
                  variant={confirm.destructive ? "destructive" : "default"}
                  size="sm"
                  disabled={busy}
                  onClick={(event) => {
                    event.preventDefault();
                    void handleConfirm();
                  }}
                >
                  {busy && <Loader2 className="size-3.5 animate-spin" />}
                  {confirm.confirmLabel ?? t("确认")}
                </Button>
              </AlertDialogAction>
            </div>
          </>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}
