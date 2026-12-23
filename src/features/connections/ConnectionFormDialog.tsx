import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ListFilter,
  Loader2,
  Lock,
  Plug,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Workflow,
} from "lucide-react";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Hint } from "@/components/simple-tooltip";
import { useApp } from "@/lib/store";
import { cn, generateClientId, generateId } from "@/lib/utils";
import type { MqttVersion } from "@/lib/types";
import {
  buildConnectionInput,
  connectionToForm,
  createEmptyConnectionForm,
  endpointSummary,
  processorLabel,
  subscriptionRowErrors,
  tlsPortAfterToggle,
  validateConnectionFields,
  type ConnectionFormValues,
  type SubscriptionRow,
} from "./connection-form";
import { ProcessingChainEditor } from "./ProcessingChainEditor";

const STATUS_TEXT: Record<string, string> = {
  connected: "已连接",
  connecting: "连接中",
  reconnecting: "重连中",
  disconnected: "未连接",
};

export function ConnectionFormDialog({ connectionId }: { connectionId: string | null }) {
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
      : "未配置";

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
      setSubmitError("请先修正标红的字段，再保存服务。");
      focusFirstError(fields, subErrors);
      return;
    }

    const input = buildConnectionInput(form, original, locked);
    setSaving(connectAfter ? "connect" : "save");
    const result = await useApp.getState().saveConnection(input);
    if (!result.ok || !result.record) {
      setSaving(null);
      setSubmitError(result.error ?? "保存服务失败，请重试。");
      return;
    }
    const record = result.record;
    const isEdit = Boolean(original);
    useApp.getState().closeDialog();
    toast.success(isEdit ? `已保存服务「${record.name}」` : `已添加服务「${record.name}」`);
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
      title: `删除服务「${original.name || "未命名服务"}」？`,
      description:
        `删除后将从本机移除该服务配置与已保存的密码` +
        (messageCount > 0 ? `，并清空该服务当前缓冲的 ${messageCount} 条报文` : "") +
        "。连接会立即结束，此操作不可撤销。",
      confirmLabel: "删除服务",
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

  const statusText = STATUS_TEXT[status] ?? "未连接";
  const passwordPlaceholder = locked
    ? hasPassword
      ? "已保存（已锁定）"
      : "未设置密码"
    : hasPassword
      ? form.clearPassword
        ? "保存后将清除已保存密码"
        : "已保存 · 留空保持不变"
      : "未设置密码";
  const passwordHint = locked
    ? hasPassword
      ? "连接参数已锁定：已保存的密码保持不变，断开连接后才可修改。"
      : "连接参数已锁定：断开连接后才可设置密码。"
    : hasPassword
      ? form.clearPassword
        ? "保存后将清除已保存的密码；若同时填写新密码，则改为更新密码。"
        : form.password.length > 0
          ? "保存后将用新密码替换已保存的密码（保存到 macOS 钥匙串）。"
          : "已在 macOS 钥匙串中保存密码；留空保持不变，填写则更新。"
      : form.password.length > 0
        ? "密码将保存到 macOS 钥匙串，不会写入 state.json。"
        : "未保存密码。密码保存在 macOS 钥匙串，不会写入 state.json。";

  const errorText = (key: string, id: string) =>
    fieldErrors[key] ? <FieldError id={id}>{fieldErrors[key]}</FieldError> : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && saving === null) useApp.getState().closeDialog();
      }}
    >
      <DialogContent className="max-w-[760px]" hideClose={saving !== null}>
        <DialogHeader>
          <DialogTitle>{original ? "编辑服务" : "添加服务"}</DialogTitle>
          <DialogDescription>
            {original
              ? "修改服务配置。已连接或正在连接时，连接参数会被锁定，仅名称、订阅与处理链可修改。"
              : "填写 MQTT 连接信息、订阅与报文处理链。保存后不会自动连接，除非点击「保存并连接」。"}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-4">
          {locked && (
            <div className="flex items-start gap-2 rounded-md border border-warn-border bg-warn-soft px-3 py-2.5 text-[11px] leading-relaxed text-warn">
              <Lock className="mt-[1px] size-3.5 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="font-medium">服务当前{statusText}，连接参数已锁定。</p>
                <p className="mt-0.5 opacity-90">
                  可修改名称、订阅与处理链；host、端口、TLS、MQTT
                  版本、Client ID、用户名、密码、Keep Alive、Clean Session
                  与自动重连需先断开连接后再修改。
                </p>
              </div>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-[11.5px] text-destructive"
            >
              <AlertTriangle className="mt-[1px] size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{submitError}</span>
            </div>
          )}

          {/* ------------------------------ 连接 ------------------------------ */}
          <section className="space-y-3" aria-labelledby="conn-section-basic">
            <SectionTitle
              id="conn-section-basic"
              icon={<Server className="size-3.5" />}
              title="连接"
              hint={endpointSummary(form.host, form.port, form.tls)}
            />

            <div>
              <Label htmlFor="conn-name">
                服务名称 <RequiredMark />
              </Label>
              <Input
                id="conn-name"
                value={form.name}
                onChange={(event) => patch({ name: event.target.value }, "name")}
                placeholder="例如 本地开发 Broker"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={fieldErrors.name ? true : undefined}
                aria-describedby={fieldErrors.name ? "conn-name-error" : undefined}
                className="mt-1.5"
              />
              {errorText("name", "conn-name-error")}
            </div>

            <div className="grid grid-cols-12 gap-3">
              <div className="col-span-7">
                <Label htmlFor="conn-host">
                  Host <RequiredMark />
                </Label>
                <Input
                  id="conn-host"
                  value={form.host}
                  onChange={(event) => patch({ host: event.target.value }, "host")}
                  placeholder="例如 127.0.0.1 或 broker.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={locked}
                  aria-invalid={fieldErrors.host ? true : undefined}
                  aria-describedby={fieldErrors.host ? "conn-host-error" : undefined}
                  className="mt-1.5 font-mono text-[11.5px]"
                />
                {errorText("host", "conn-host-error")}
              </div>
              <div className="col-span-2">
                <Label htmlFor="conn-port">
                  端口 <RequiredMark />
                </Label>
                <Input
                  id="conn-port"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={65535}
                  value={form.port}
                  onChange={(event) => patch({ port: event.target.value }, "port")}
                  placeholder={form.tls ? "8883" : "1883"}
                  disabled={locked}
                  aria-invalid={fieldErrors.port ? true : undefined}
                  aria-describedby={fieldErrors.port ? "conn-port-error" : undefined}
                  className="mt-1.5 font-mono text-[11.5px] tabular-nums"
                />
                {errorText("port", "conn-port-error")}
              </div>
              <div className="col-span-3">
                <Label htmlFor="conn-tls">TLS 加密</Label>
                <div
                  className={cn(
                    "mt-1.5 flex h-8 items-center justify-between gap-2 rounded-md border border-input bg-[var(--input-bg)] px-2.5",
                    locked && "opacity-60",
                  )}
                >
                  <span className="truncate text-[11px] text-foreground">
                    {form.tls ? "已启用" : "未启用"}
                  </span>
                  <Switch
                    id="conn-tls"
                    checked={form.tls}
                    onCheckedChange={handleTlsChange}
                    disabled={locked}
                    aria-label="TLS 加密"
                    title="启用 TLS 时默认端口切换为 8883，关闭后回到 1883"
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-12 gap-3">
              <div className="col-span-4">
                <Label htmlFor="conn-mqttVersion">MQTT 版本</Label>
                <Select
                  value={form.mqttVersion}
                  onValueChange={(value) => patch({ mqttVersion: value as MqttVersion })}
                  disabled={locked}
                >
                  <SelectTrigger id="conn-mqttVersion" className="mt-1.5" aria-label="MQTT 版本">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="3.1.1">MQTT 3.1.1</SelectItem>
                    <SelectItem value="5">MQTT 5</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="col-span-8">
                <Label htmlFor="conn-clientId">
                  Client ID <RequiredMark />
                </Label>
                <div className="mt-1.5 flex items-center gap-1.5">
                  <Input
                    id="conn-clientId"
                    value={form.clientId}
                    onChange={(event) =>
                      patch({ clientId: event.target.value }, "clientId")
                    }
                    placeholder="mqtt-watch-xxxxxxxx"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={locked}
                    aria-invalid={fieldErrors.clientId ? true : undefined}
                    aria-describedby={fieldErrors.clientId ? "conn-clientId-error" : undefined}
                    className="font-mono text-[11.5px]"
                  />
                  <Hint label="重新生成默认 Client ID">
                    <button
                      type="button"
                      aria-label="重新生成默认 Client ID"
                      onClick={handleRegenerateClientId}
                      disabled={locked}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-40"
                    >
                      <RefreshCw className="size-3.5" />
                    </button>
                  </Hint>
                </div>
                {errorText("clientId", "conn-clientId-error")}
                <p className="mt-1 text-[10px] leading-relaxed text-faint">
                  新建时默认生成 mqtt-watch-8 位十六进制；保存后沿用，不会每次连接随机变化。
                </p>
              </div>
            </div>

            <div className="grid grid-cols-12 gap-3">
              <div className="col-span-6">
                <Label htmlFor="conn-username">用户名</Label>
                <Input
                  id="conn-username"
                  value={form.username}
                  onChange={(event) => patch({ username: event.target.value })}
                  placeholder="可选"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={locked}
                  className="mt-1.5"
                />
              </div>
              <div className="col-span-6">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="conn-password">密码</Label>
                  {hasPassword && !locked && (
                    <button
                      type="button"
                      onClick={handleToggleClearPassword}
                      className="text-[10.5px] text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/45"
                    >
                      {form.clearPassword ? "撤销清除密码" : "清除已保存的密码"}
                    </button>
                  )}
                </div>
                <Input
                  id="conn-password"
                  type="password"
                  value={form.password}
                  onChange={(event) => handlePasswordChange(event.target.value)}
                  placeholder={passwordPlaceholder}
                  autoComplete="new-password"
                  disabled={locked}
                  className="mt-1.5"
                />
                <p className="mt-1 text-[10px] leading-relaxed text-faint">{passwordHint}</p>
              </div>
            </div>

            <div className="grid grid-cols-12 gap-3">
              <div className="col-span-4">
                <Label htmlFor="conn-keepAlive">Keep Alive（秒）</Label>
                <Input
                  id="conn-keepAlive"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={65535}
                  value={form.keepAliveSecs}
                  onChange={(event) =>
                    patch({ keepAliveSecs: event.target.value }, "keepAlive")
                  }
                  disabled={locked}
                  aria-invalid={fieldErrors.keepAlive ? true : undefined}
                  aria-describedby={fieldErrors.keepAlive ? "conn-keepAlive-error" : undefined}
                  className="mt-1.5 font-mono text-[11.5px] tabular-nums"
                />
                {errorText("keepAlive", "conn-keepAlive-error")}
              </div>
              <div className="col-span-4">
                <Label htmlFor="conn-cleanSession">Clean Session</Label>
                <div
                  className={cn(
                    "mt-1.5 flex h-8 items-center justify-between gap-2 rounded-md border border-input bg-[var(--input-bg)] px-2.5",
                    locked && "opacity-60",
                  )}
                >
                  <span className="truncate text-[11px] text-foreground">连接时清除会话</span>
                  <Switch
                    id="conn-cleanSession"
                    checked={form.cleanSession}
                    onCheckedChange={(checked) => patch({ cleanSession: checked })}
                    disabled={locked}
                    aria-label="Clean Session"
                  />
                </div>
              </div>
              <div className="col-span-4">
                <Label htmlFor="conn-autoReconnect">自动重连</Label>
                <div
                  className={cn(
                    "mt-1.5 flex h-8 items-center justify-between gap-2 rounded-md border border-input bg-[var(--input-bg)] px-2.5",
                    locked && "opacity-60",
                  )}
                >
                  <span className="truncate text-[11px] text-foreground">断线后指数退避</span>
                  <Switch
                    id="conn-autoReconnect"
                    checked={form.autoReconnect}
                    onCheckedChange={(checked) => patch({ autoReconnect: checked })}
                    disabled={locked}
                    aria-label="自动重连"
                  />
                </div>
              </div>
            </div>
          </section>

          <div className="h-px bg-border" aria-hidden="true" />

          {/* ------------------------------ 订阅 ------------------------------ */}
          <section className="space-y-2" aria-labelledby="conn-section-sub">
            <SectionTitle
              id="conn-section-sub"
              icon={<ListFilter className="size-3.5" />}
              title="订阅"
              hint={`${subCount} 条订阅`}
            />
            <p className="text-[10.5px] leading-relaxed text-muted-foreground">
              {locked
                ? "服务已连接：保存后新增、删除或修改 QoS 的订阅会立即发送给 broker，SUBACK 失败会在界面提示。"
                : "连接成功后会自动订阅下列全部 topic；修改后需重新保存。"}{" "}
              支持 + 单级通配与 # 多级通配（# 只能在最后一级），同一服务内 filter 不能重复；留空的订阅行不会保存。
            </p>

            {form.subscriptions.length === 0 ? (
              <div className="rounded-md border border-dashed border-border-strong bg-surface-2 px-3 py-2 text-[11px] text-muted-foreground">
                还没有订阅。保存后可在连接时自动订阅；也可以稍后回来添加。
              </div>
            ) : (
              <div className="space-y-1.5">
                {form.subscriptions.map((row, index) => {
                  const err = subErrors[row.key];
                  return (
                    <div key={row.key}>
                      <div className="grid grid-cols-[minmax(0,1fr)_92px_28px] items-center gap-1.5">
                        <Input
                          id={`sub-${row.key}`}
                          value={row.filter}
                          onChange={(event) =>
                            updateSubscription(row.key, { filter: event.target.value })
                          }
                          placeholder={
                            index === 0 ? "例如 factory/+/state 或 alarm/#" : "topic filter"
                          }
                          aria-label={`订阅 filter ${index + 1}`}
                          aria-invalid={err ? true : undefined}
                          aria-describedby={err ? `sub-${row.key}-error` : undefined}
                          spellCheck={false}
                          autoComplete="off"
                          className="font-mono text-[11.5px]"
                        />
                        <Select
                          value={String(row.qos)}
                          onValueChange={(value) =>
                            updateSubscription(row.key, { qos: Number(value) as 0 | 1 | 2 })
                          }
                        >
                          <SelectTrigger
                            aria-label={`订阅 ${index + 1} 的 QoS`}
                            className="h-8 font-mono text-[11px]"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="0">QoS 0</SelectItem>
                            <SelectItem value="1">QoS 1</SelectItem>
                            <SelectItem value="2">QoS 2</SelectItem>
                          </SelectContent>
                        </Select>
                        <Hint label="删除订阅">
                          <button
                            type="button"
                            aria-label={`删除订阅 ${index + 1}`}
                            onClick={() => removeSubscription(row.key)}
                            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-destructive-soft hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/45"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </Hint>
                      </div>
                      {err && (
                        <FieldError id={`sub-${row.key}-error`}>{err}</FieldError>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <Button type="button" size="xs" variant="outline" onClick={addSubscription}>
              <Plus className="size-3" />
              添加订阅
            </Button>
          </section>

          <div className="h-px bg-border" aria-hidden="true" />

          {/* ------------------------------ 处理链 ------------------------------ */}
          <section className="space-y-2" aria-labelledby="conn-section-chain">
            <SectionTitle
              id="conn-section-chain"
              icon={<Workflow className="size-3.5" />}
              title="报文处理链"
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
              删除服务
            </Button>
          )}
          <div className="flex-1" />
          <Button variant="outline" size="sm" onClick={close} disabled={saving !== null}>
            取消
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void submit(false)}
            disabled={saving !== null}
          >
            {saving === "save" && <Loader2 className="size-3.5 animate-spin" />}
            保存
          </Button>
          {!locked && (
            <Button size="sm" onClick={() => void submit(true)} disabled={saving !== null}>
              {saving === "connect" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Plug className="size-3.5" />
              )}
              保存并连接
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RequiredMark() {
  return (
    <span className="text-destructive" aria-hidden="true">
      {" "}
      *
    </span>
  );
}

function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p
      id={id}
      role="alert"
      className="mt-1 flex items-start gap-1 text-[10.5px] leading-relaxed text-destructive"
    >
      <AlertTriangle className="mt-[1px] size-3 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{children}</span>
    </p>
  );
}

function SectionTitle({
  icon,
  title,
  hint,
  id,
}: {
  icon: ReactNode;
  title: string;
  hint?: ReactNode;
  id?: string;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      <h3 id={id} className="shrink-0 text-[12px] font-semibold text-foreground">
        {title}
      </h3>
      {hint && (
        <span className="ml-auto min-w-0 truncate pl-2 font-mono text-[10px] text-faint">
          {hint}
        </span>
      )}
    </div>
  );
}
