import { RefreshCw, Server } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Hint } from "@/components/simple-tooltip";
import type { MqttVersion } from "@/lib/types";
import { useT } from "@/lib/i18n";
import {
  describePasswordField,
  endpointSummary,
  type ConnectionFormValues,
} from "./connection-form";
import { FieldError, RequiredMark, SectionTitle } from "./ConnectionFormBits";
import { SwitchField } from "./SwitchField";

export type ConnectionFieldsProps = {
  form: ConnectionFormValues;
  fieldErrors: Record<string, string>;
  locked: boolean;
  hasPassword: boolean;
  patch: (partial: Partial<ConnectionFormValues>, errorKey?: string) => void;
  onTlsChange: (tls: boolean) => void;
  onRegenerateClientId: () => void;
  onPasswordChange: (value: string) => void;
  onToggleClearPassword: () => void;
};

/** 「连接」表单区：名称 / 地址 / TLS / MQTT 版本 / Client ID / 认证 / Keep Alive 与开关。 */
export function ConnectionFields({
  form,
  fieldErrors,
  locked,
  hasPassword,
  patch,
  onTlsChange,
  onRegenerateClientId,
  onPasswordChange,
  onToggleClearPassword,
}: ConnectionFieldsProps) {
  const t = useT();
  const errorText = (key: string, id: string) =>
    fieldErrors[key] ? <FieldError id={id}>{fieldErrors[key]}</FieldError> : null;
  const passwordField = describePasswordField({
    locked,
    hasPassword,
    password: form.password,
    clearPassword: form.clearPassword,
  });

  return (
    <section className="space-y-3" aria-labelledby="conn-section-basic">
      <SectionTitle
        id="conn-section-basic"
        icon={<Server className="size-3.5" />}
        title={t("连接")}
        hint={endpointSummary(form.host, form.port, form.tls)}
      />

      <div>
        <Label htmlFor="conn-name">
          {t("服务名称")} <RequiredMark />
        </Label>
        <Input
          id="conn-name"
          value={form.name}
          onChange={(event) => patch({ name: event.target.value }, "name")}
          placeholder={t("例如 本地开发 Broker")}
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
            placeholder={t("例如 127.0.0.1 或 broker.example.com")}
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            aria-invalid={fieldErrors.host ? true : undefined}
            aria-describedby={fieldErrors.host ? "conn-host-error" : undefined}
            className="mt-1.5 font-mono text-11-5"
          />
          {errorText("host", "conn-host-error")}
        </div>
        <div className="col-span-2">
          <Label htmlFor="conn-port">
            {t("端口")} <RequiredMark />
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
            className="mt-1.5 font-mono text-11-5 tabular-nums"
          />
          {errorText("port", "conn-port-error")}
        </div>
        <div className="col-span-3">
          <Label htmlFor="conn-tls">{t("TLS 加密")}</Label>
          <SwitchField
            id="conn-tls"
            label={form.tls ? t("已启用") : t("未启用")}
            checked={form.tls}
            onCheckedChange={onTlsChange}
            disabled={locked}
            ariaLabel={t("TLS 加密")}
            title={t("启用 TLS 时默认端口切换为 8883，关闭后回到 1883")}
          />
        </div>
      </div>

      <div className="grid grid-cols-12 gap-3">
        <div className="col-span-4">
          <Label htmlFor="conn-mqttVersion">{t("MQTT 版本")}</Label>
          <Select
            value={form.mqttVersion}
            onValueChange={(value) => patch({ mqttVersion: value as MqttVersion })}
            disabled={locked}
          >
            <SelectTrigger
              id="conn-mqttVersion"
              className="mt-1.5"
              aria-label={t("MQTT 版本")}
            >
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
              onChange={(event) => patch({ clientId: event.target.value }, "clientId")}
              placeholder="mqtt-watch-xxxxxxxx"
              autoComplete="off"
              spellCheck={false}
              disabled={locked}
              aria-invalid={fieldErrors.clientId ? true : undefined}
              aria-describedby={fieldErrors.clientId ? "conn-clientId-error" : undefined}
              className="font-mono text-11-5"
            />
            <Hint label={t("重新生成默认 Client ID")}>
              <button
                type="button"
                aria-label={t("重新生成默认 Client ID")}
                onClick={onRegenerateClientId}
                disabled={locked}
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md border border-input text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-40"
              >
                <RefreshCw className="size-3.5" />
              </button>
            </Hint>
          </div>
          {errorText("clientId", "conn-clientId-error")}
          <p className="mt-1 text-10 leading-relaxed text-faint">
            {t("新建时默认生成 mqtt-watch-8 位十六进制；保存后沿用，不会每次连接随机变化。")}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-12 gap-3">
        <div className="col-span-6">
          <Label htmlFor="conn-username">{t("用户名")}</Label>
          <Input
            id="conn-username"
            value={form.username}
            onChange={(event) => patch({ username: event.target.value })}
            placeholder={t("可选")}
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            className="mt-1.5"
          />
        </div>
        <div className="col-span-6">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="conn-password">{t("密码")}</Label>
            {hasPassword && !locked && (
              <button
                type="button"
                onClick={onToggleClearPassword}
                className="text-10-5 text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/45"
              >
                {form.clearPassword ? t("撤销清除密码") : t("清除已保存的密码")}
              </button>
            )}
          </div>
          <Input
            id="conn-password"
            type="password"
            value={form.password}
            onChange={(event) => onPasswordChange(event.target.value)}
            placeholder={passwordField.placeholder}
            autoComplete="new-password"
            disabled={locked}
            className="mt-1.5"
          />
          <p className="mt-1 text-10 leading-relaxed text-faint">{passwordField.hint}</p>
        </div>
      </div>

      <div className="grid grid-cols-12 gap-3">
        <div className="col-span-4">
          <Label htmlFor="conn-keepAlive">{t("Keep Alive（秒）")}</Label>
          <Input
            id="conn-keepAlive"
            type="number"
            inputMode="numeric"
            min={0}
            max={65535}
            value={form.keepAliveSecs}
            onChange={(event) => patch({ keepAliveSecs: event.target.value }, "keepAlive")}
            disabled={locked}
            aria-invalid={fieldErrors.keepAlive ? true : undefined}
            aria-describedby={fieldErrors.keepAlive ? "conn-keepAlive-error" : undefined}
            className="mt-1.5 font-mono text-11-5 tabular-nums"
          />
          {errorText("keepAlive", "conn-keepAlive-error")}
        </div>
        <div className="col-span-4">
          <Label htmlFor="conn-cleanSession">Clean Session</Label>
          <SwitchField
            id="conn-cleanSession"
            label={t("连接时清除会话")}
            checked={form.cleanSession}
            onCheckedChange={(checked) => patch({ cleanSession: checked })}
            disabled={locked}
            ariaLabel="Clean Session"
          />
        </div>
        <div className="col-span-4">
          <Label htmlFor="conn-autoReconnect">{t("自动重连")}</Label>
          <SwitchField
            id="conn-autoReconnect"
            label={t("断线后指数退避")}
            checked={form.autoReconnect}
            onCheckedChange={(checked) => patch({ autoReconnect: checked })}
            disabled={locked}
            ariaLabel={t("自动重连")}
          />
        </div>
      </div>
    </section>
  );
}
