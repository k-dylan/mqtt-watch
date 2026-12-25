import { useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Lock, Plug, Trash2, Workflow } from "lucide-react";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useApp } from "@/lib/store";
import { statusText as effectiveStatusText } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { processorLabel } from "@/lib/processor-options";
import { generateClientId, generateId } from "@/lib/utils";
import {
  buildConnectionInput,
  connectionToForm,
  createEmptyConnectionForm,
  subscriptionRowErrors,
  tlsPortAfterToggle,
  validateConnectionFields,
  type ConnectionFormValues,
  type SubscriptionRow,
} from "./connection-form";
import { ConnectionFields } from "./ConnectionFields";
import { SectionTitle } from "./ConnectionFormBits";
import { ProcessingChainEditor } from "./ProcessingChainEditor";
import { SubscriptionEditor } from "./SubscriptionEditor";

/**
 * 添加 / 编辑服务弹窗：表单状态与提交编排。
 * 字段区、订阅编辑器、处理链编辑器、开关行分别在各自文件；密码文案见 describePasswordField。
 */
export function ConnectionFormDialog({ connectionId }: { connectionId: string | null }) {
  const t = useT();
  const connections = useApp((s) => s.connections);
  const runtimes = useApp((s) => s.runtimes);

  const original = connectionId
    ? connections.find((c) => c.id === connectionId) ?? null
    : null;
  const status = connectionId
    ? runtimes[connectionId]?.status ?? "disconnected"
    : "disconnected";
  const locked = Boolean(original) && status !== "disconnected";
  const hasPassword = original?.hasPassword ?? false;

  const [form, setForm] = useState<ConnectionFormValues>(() =>
    original ? connectionToForm(original) : createEmptyConnectionForm(),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState<"save" | "connect" | null>(null);

  const subErrors = useMemo(
    () => subscriptionRowErrors(form.subscriptions),
    [form.subscriptions],
  );
  const subCount = form.subscriptions.filter((row) => row.filter.trim().length > 0).length;
  const chainSummary =
    form.processingChain.length > 0
      ? form.processingChain.map((step) => processorLabel(step.kind)).join(" → ")
      : t("未配置");

  /* ------------------------------ 表单更新 ------------------------------ */

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (submitError) setSubmitError(null);
  };

  const patch = (partial: Partial<ConnectionFormValues>, errorKey?: string) => {
    setForm((prev) => ({ ...prev, ...partial }));
    if (errorKey) clearFieldError(errorKey);
    else if (submitError) setSubmitError(null);
  };

  const handleTlsChange = (tls: boolean) => {
    setForm((prev) => ({
      ...prev,
      tls,
      port: tlsPortAfterToggle(prev.port, tls),
    }));
    clearFieldError("port");
  };

  const handleRegenerateClientId = () => {
    patch({ clientId: generateClientId() }, "clientId");
  };

  const handlePasswordChange = (value: string) => {
    setForm((prev) => ({
      ...prev,
      password: value,
      clearPassword: value.length > 0 ? false : prev.clearPassword,
    }));
    if (submitError) setSubmitError(null);
  };

  const handleToggleClearPassword = () => {
    setForm((prev) => ({
      ...prev,
      password: "",
      clearPassword: !prev.clearPassword,
    }));
    if (submitError) setSubmitError(null);
  };

  const updateSubscription = (
    key: string,
    changes: Partial<Pick<SubscriptionRow, "filter" | "qos">>,
  ) => {
    setForm((prev) => ({
      ...prev,
      subscriptions: prev.subscriptions.map((row) =>
        row.key === key ? { ...row, ...changes } : row,
      ),
    }));
    if (submitError) setSubmitError(null);
  };

  const addSubscription = () => {
    setForm((prev) => ({
      ...prev,
      subscriptions: [
        ...prev.subscriptions,
        { key: generateId("sub"), filter: "", qos: 0 },
      ],
    }));
  };

  const removeSubscription = (key: string) => {
    setForm((prev) => ({
      ...prev,
      subscriptions: prev.subscriptions.filter((row) => row.key !== key),
    }));
  };

  /* ------------------------------ 提交 / 删除 ------------------------------ */

  const focusFirstError = (
    fields: Record<string, string>,
    subs: Record<string, string>,
  ) => {
    const fieldKey = Object.keys(fields)[0];
    const subKey = Object.keys(subs)[0];
    const id = fieldKey ? `conn-${fieldKey}` : subKey ? `sub-${subKey}` : null;
    if (!id) return;
    window.setTimeout(() => {
      const el = document.getElementById(id);
      if (el) {
        el.focus();
        el.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }, 40);
  };

  const submit = async (connectAfter: boolean) => {
    if (saving) return;
    const fields = validateConnectionFields(form, locked);
    setFieldErrors(fields);
    setSubmitError(null);
    if (Object.keys(fields).length > 0 || Object.keys(subErrors).length > 0) {
      setSubmitError(t("请先修正标红的字段，再保存服务。"));
      focusFirstError(fields, subErrors);
      return;
    }

    const input = buildConnectionInput(form, original, locked);
    setSaving(connectAfter ? "connect" : "save");
    const result = await useApp.getState().saveConnection(input);
    if (!result.ok || !result.record) {
      setSaving(null);
      setSubmitError(result.error ?? t("保存服务失败，请重试。"));
      return;
    }
    const record = result.record;
    const isEdit = Boolean(original);
    useApp.getState().closeDialog();
    toast.success(
      isEdit
        ? t("已保存服务「{name}」", { name: record.name })
        : t("已添加服务「{name}」", { name: record.name }),
    );
    if (connectAfter) {
      await useApp.getState().connectConnection(record.id);
    }
    setSaving(null);
  };

  const handleDelete = () => {
    if (!original) return;
    const messageCount = useApp
      .getState()
      .messages.filter((m) => m.connectionId === original.id).length;
    useApp.getState().openConfirm({
      title: t("删除服务「{name}」？", {
        name: original.name || t("未命名服务"),
      }),
      description:
        t("删除后将从本机移除该服务配置与已保存的密码") +
        (messageCount > 0
          ? t("，并清空该服务当前缓冲的 {count} 条报文", { count: messageCount })
          : "") +
        t("。连接会立即结束，此操作不可撤销。"),
      confirmLabel: t("删除服务"),
      destructive: true,
      onConfirm: async () => {
        await useApp.getState().deleteConnection(original.id);
      },
    });
  };

  const close = () => {
    if (saving) return;
    useApp.getState().closeDialog();
  };

  const statusText = effectiveStatusText(status);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && saving === null) useApp.getState().closeDialog();
      }}
    >
      <DialogContent className="max-w-[760px]" hideClose={saving !== null}>
        <DialogHeader>
          <DialogTitle>{original ? t("编辑服务") : t("添加服务")}</DialogTitle>
          <DialogDescription>
            {original
              ? t(
                  "修改服务配置。已连接或正在连接时，连接参数会被锁定，仅名称、订阅与处理链可修改。",
                )
              : t(
                  "填写 MQTT 连接信息、订阅与报文处理链。保存后不会自动连接，除非点击「保存并连接」。",
                )}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-4">
          {locked && (
            <div className="flex items-start gap-2 rounded-md border border-warn-border bg-warn-soft px-3 py-2.5 text-11 leading-relaxed text-warn">
              <Lock className="mt-[1px] size-3.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {t("服务当前{status}，连接参数已锁定。", { status: statusText })}
                </p>
                <p className="mt-0.5 opacity-90">
                  {t(
                    "可修改名称、订阅与处理链；host、端口、TLS、MQTT 版本、Client ID、用户名、密码、Keep Alive、Clean Session 与自动重连需先断开连接后再修改。",
                  )}
                </p>
              </div>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-11-5 text-destructive"
            >
              <AlertTriangle className="mt-[1px] size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{submitError}</span>
            </div>
          )}

          <ConnectionFields
            form={form}
            fieldErrors={fieldErrors}
            locked={locked}
            hasPassword={hasPassword}
            patch={patch}
            onTlsChange={handleTlsChange}
            onRegenerateClientId={handleRegenerateClientId}
            onPasswordChange={handlePasswordChange}
            onToggleClearPassword={handleToggleClearPassword}
          />

          <div className="h-px bg-border" aria-hidden="true" />

          <SubscriptionEditor
            rows={form.subscriptions}
            errors={subErrors}
            count={subCount}
            locked={locked}
            onUpdate={updateSubscription}
            onAdd={addSubscription}
            onRemove={removeSubscription}
          />

          <div className="h-px bg-border" aria-hidden="true" />

          {/* ------------------------------ 处理链 ------------------------------ */}
          <section className="space-y-2" aria-labelledby="conn-section-chain">
            <SectionTitle
              id="conn-section-chain"
              icon={<Workflow className="size-3.5" />}
              title={t("报文处理链")}
              hint={chainSummary}
            />
            <ProcessingChainEditor
              steps={form.processingChain}
              disabled={saving !== null}
              onChange={(chain) => {
                setForm((prev) => ({ ...prev, processingChain: chain }));
                if (submitError) setSubmitError(null);
              }}
            />
          </section>
        </DialogBody>

        <DialogFooter>
          {original && (
            <Button
              variant="destructive-outline"
              size="sm"
              onClick={handleDelete}
              disabled={saving !== null}
            >
              <Trash2 className="size-3.5" />
              {t("删除服务")}
            </Button>
          )}
          <div className="flex-1" />
          <Button variant="outline" size="sm" onClick={close} disabled={saving !== null}>
            {t("取消")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void submit(false)}
            disabled={saving !== null}
          >
            {saving === "save" && <Loader2 className="size-3.5 animate-spin" />}
            {t("保存")}
          </Button>
          {!locked && (
            <Button size="sm" onClick={() => void submit(true)} disabled={saving !== null}>
              {saving === "connect" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Plug className="size-3.5" />
              )}
              {t("保存并连接")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
