import { useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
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
import { useApp } from "@/lib/store";
import { formatNumber } from "@/lib/format";
import { THEME_OPTIONS } from "@/lib/theme-options";
import {
  DEFAULT_TYPOGRAPHY,
  MONO_FONT_OPTIONS,
  MONO_FONT_SIZE_OPTIONS,
  MONO_FONT_STACKS,
  UI_FONT_OPTIONS,
  UI_FONT_SIZE_OPTIONS,
  UI_FONT_STACKS,
} from "@/lib/typography-options";
import { handleRadioGroupKeyDown } from "@/lib/a11y";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import type {
  LanguagePreference,
  MonoFontPreference,
  ThemePreference,
  UiFontPreference,
} from "@/lib/types";

const LIMIT_MIN = 1000;
const LIMIT_MAX = 100000;
const PRESETS = [5000, 20000, 50000, 100000];

export function SettingsDialog() {
  const t = useT();
  const preferences = useApp((s) => s.preferences);
  const [limitInput, setLimitInput] = useState(() =>
    String(preferences.messageLimitPerConnection),
  );
  const [theme, setTheme] = useState<ThemePreference>(preferences.theme);
  const [language, setLanguage] = useState<LanguagePreference>(preferences.language);
  const [uiFont, setUiFont] = useState<UiFontPreference>(preferences.uiFont);
  const [uiFontSize, setUiFontSize] = useState(preferences.uiFontSize);
  const [monoFont, setMonoFont] = useState<MonoFontPreference>(preferences.monoFont);
  const [monoFontSize, setMonoFontSize] = useState(preferences.monoFontSize);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const close = () => {
    if (!pending) useApp.getState().closeDialog();
  };

  const typographyAtDefault =
    uiFont === DEFAULT_TYPOGRAPHY.uiFont &&
    uiFontSize === DEFAULT_TYPOGRAPHY.uiFontSize &&
    monoFont === DEFAULT_TYPOGRAPHY.monoFont &&
    monoFontSize === DEFAULT_TYPOGRAPHY.monoFontSize;

  const restoreTypography = () => {
    setUiFont(DEFAULT_TYPOGRAPHY.uiFont);
    setUiFontSize(DEFAULT_TYPOGRAPHY.uiFontSize);
    setMonoFont(DEFAULT_TYPOGRAPHY.monoFont);
    setMonoFontSize(DEFAULT_TYPOGRAPHY.monoFontSize);
  };

  const handleSave = async () => {
    if (pending) return;
    const raw = limitInput.trim();
    if (!/^\d+$/.test(raw)) {
      setError(t("每连接报文上限需为 1,000–100,000 之间的整数。"));
      return;
    }
    const limit = Number(raw);
    if (!Number.isInteger(limit) || limit < LIMIT_MIN || limit > LIMIT_MAX) {
      setError(t("每连接报文上限需在 1,000–100,000 之间。"));
      return;
    }
    setError(null);
    setPending(true);
    const result = await useApp.getState().savePreferences({
      messageLimitPerConnection: limit,
      theme,
      language,
      uiFont,
      uiFontSize,
      monoFont,
      monoFontSize,
    });
    setPending(false);
    if (result.ok) {
      useApp.getState().closeDialog();
    } else {
      setError(result.error ?? t("保存设置失败，请重试。"));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-w-[480px]" hideClose={pending}>
        <DialogHeader>
          <DialogTitle>{t("设置")}</DialogTitle>
          <DialogDescription>
            {t("偏好保存在本机，对所有服务生效；报文只保存在本次运行的内存中。")}
          </DialogDescription>
        </DialogHeader>

        <DialogBody>
          {/* 报文缓冲上限 */}
          <section aria-labelledby="settings-buffer-title">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3
                  id="settings-buffer-title"
                  className="text-12 font-semibold text-foreground"
                >
                  {t("每连接报文上限")}
                </h3>
                <p className="mt-0.5 text-10-5 leading-relaxed text-muted-foreground">
                  {t(
                    "每个服务最多保留最近 N 条报文（1,000–100,000），超出时只淘汰该服务最旧的报文。",
                  )}
                </p>
              </div>
            </div>

            <div className="mt-3 flex items-center gap-2">
              <div className="relative w-[168px]">
                <Input
                  id="settings-limit"
                  type="number"
                  inputMode="numeric"
                  min={LIMIT_MIN}
                  max={LIMIT_MAX}
                  step={1000}
                  value={limitInput}
                  onChange={(event) => {
                    setLimitInput(event.target.value);
                    if (error) setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleSave();
                  }}
                   aria-label={t("每连接报文上限")}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? "settings-limit-error" : undefined}
                  className="pr-12 text-right font-mono tabular-nums"
                />
                <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-10 text-faint">
                  {t("条")}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {PRESETS.map((preset) => {
                  const active = limitInput.trim() === String(preset);
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        setLimitInput(String(preset));
                        if (error) setError(null);
                      }}
                      aria-pressed={active}
                      className={cn(
                        "inline-flex h-6 items-center rounded-md border px-2 font-mono text-10 tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45",
                        active
                          ? "border-primary-border bg-primary-soft font-medium text-primary"
                          : "border-border bg-surface text-muted-foreground hover:border-border-strong hover:text-foreground",
                      )}
                    >
                      {formatNumber(preset)}
                    </button>
                  );
                })}
              </div>
            </div>

            {error && (
              <p
                id="settings-limit-error"
                role="alert"
                className="mt-2 flex items-start gap-1.5 text-11 text-destructive"
              >
                <AlertTriangle className="mt-[1px] size-3.5 shrink-0" />
                {error}
              </p>
            )}

            <p className="mt-2 text-10 leading-relaxed text-faint">
              {t(
                "修改保存后立即按新上限裁剪各连接最旧的报文，并重新获取快照；已被淘汰的报文无法恢复。",
              )}{" "}
              {t("调小上限会立即丢弃超出部分，请谨慎操作。")}
            </p>
          </section>

          <div className="my-4 h-px bg-border" aria-hidden="true" />

          {/* 外观主题 */}
          <section aria-labelledby="settings-theme-title">
            <h3
              id="settings-theme-title"
              className="text-12 font-semibold text-foreground"
            >
              {t("外观主题")}
            </h3>
            <p className="mt-0.5 text-10-5 leading-relaxed text-muted-foreground">
              {t("跟随系统时会监听 macOS 的亮暗切换；保存后立即生效并写入偏好。")}
            </p>
            <div
              role="radiogroup"
              aria-label={t("外观主题")}
              onKeyDown={handleRadioGroupKeyDown}
              className="mt-3 grid grid-cols-3 gap-2"
            >
              {THEME_OPTIONS.map((option) => {
                const Icon = option.icon;
                const active = theme === option.value;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setTheme(option.value)}
                    className={cn(
                      "flex flex-col items-center gap-1.5 rounded-lg border px-2 py-3 text-center outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45",
                      active
                        ? "border-primary bg-primary-soft"
                        : "border-border bg-surface hover:border-border-strong hover:bg-surface-2",
                    )}
                  >
                    <Icon
                      className={cn(
                        "size-4",
                        active ? "text-primary" : "text-muted-foreground",
                      )}
                    />
                    <span
                      className={cn(
                        "text-11-5",
                        active
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      {t(option.labelKey)}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          <div className="my-4 h-px bg-border" aria-hidden="true" />

          {/* 界面语言 */}
          <section aria-labelledby="settings-language-title">
            <h3
              id="settings-language-title"
              className="text-12 font-semibold text-foreground"
            >
              {t("界面语言")}
            </h3>
            <p className="mt-0.5 text-10-5 leading-relaxed text-muted-foreground">
              {t("选择界面与提示消息的语言；保存后立即生效。")}
            </p>
            <div className="mt-3 flex items-center gap-2">
              <Select
                value={language}
                onValueChange={(value) => setLanguage(value as LanguagePreference)}
              >
                <SelectTrigger aria-label={t("界面语言")} className="w-[200px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="system">{t("跟随系统")}</SelectItem>
                  <SelectItem value="zh-CN">简体中文</SelectItem>
                  <SelectItem value="en-US">English</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </section>

          <div className="my-4 h-px bg-border" aria-hidden="true" />

          {/* 文字样式 */}
          <section aria-labelledby="settings-typography-title">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3
                  id="settings-typography-title"
                  className="text-12 font-semibold text-foreground"
                >
                  {t("文字样式")}
                </h3>
                <p className="mt-0.5 text-10-5 leading-relaxed text-muted-foreground">
                  {t("界面文字与报文 / 代码文字可分别选择字体和字号，保存后立即生效。")}
                </p>
              </div>
              <button
                type="button"
                onClick={restoreTypography}
                disabled={typographyAtDefault || pending}
                className="shrink-0 rounded text-10-5 text-muted-foreground underline-offset-2 outline-none transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-40"
              >
                {t("恢复默认")}
              </button>
            </div>

            <div
              role="group"
              aria-label={t("文字样式预览")}
              className="mt-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5"
            >
              <p className="text-10 font-medium text-faint">{t("预览")}</p>
              <p
                className="mt-1 break-words text-foreground"
                style={{
                  fontFamily: UI_FONT_STACKS[uiFont],
                  fontSize: `${uiFontSize}px`,
                  lineHeight: 1.5,
                }}
              >
                {t("服务列表 · 主题 · 设置")}
              </p>
              <p
                className="mt-1.5 break-words whitespace-pre-wrap text-foreground/85"
                style={{
                  fontFamily: MONO_FONT_STACKS[monoFont],
                  fontSize: `${monoFontSize}px`,
                  lineHeight: 1.55,
                }}
              >
                {'factory/line-1/state · {"status":"running","temp":23.5}'}
              </p>
            </div>

            <div className="mt-3 space-y-2">
              <div className="flex items-center gap-2">
                <span className="w-[80px] shrink-0 text-11 font-medium text-foreground">
                  {t("界面文字")}
                </span>
                <Select
                  value={uiFont}
                  onValueChange={(value) => setUiFont(value as UiFontPreference)}
                >
                  <SelectTrigger aria-label={t("界面字体")} className="min-w-0 flex-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {UI_FONT_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {t(option.labelKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={String(uiFontSize)}
                  onValueChange={(value) => setUiFontSize(Number(value))}
                >
                  <SelectTrigger aria-label={t("界面字号")} className="w-[92px] shrink-0">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {UI_FONT_SIZE_OPTIONS.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {size} px
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex items-center gap-2">
                <span className="w-[80px] shrink-0 text-11 font-medium text-foreground">
                  {t("报文/代码")}
                </span>
                <Select
                  value={monoFont}
                  onValueChange={(value) => setMonoFont(value as MonoFontPreference)}
                >
                  <SelectTrigger
                    aria-label={t("报文/代码字体")}
                    className="min-w-0 flex-1"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MONO_FONT_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {t(option.labelKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select
                  value={String(monoFontSize)}
                  onValueChange={(value) => setMonoFontSize(Number(value))}
                >
                  <SelectTrigger
                    aria-label={t("报文/代码字号")}
                    className="w-[92px] shrink-0"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MONO_FONT_SIZE_OPTIONS.map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {size} px
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </section>

          <div className="mt-4 rounded-md border border-border bg-surface-2 px-3 py-2 text-10 leading-relaxed text-faint">
            {t("MQTT Watch 0.1.0 · 报文缓冲不写磁盘，关闭应用即清空；需要留存时请导出。")}
          </div>
        </DialogBody>

        <DialogFooter>
          <Label
            htmlFor="settings-limit"
            className="hidden text-10 font-normal text-faint sm:inline"
          >
            {t("当前上限 {count} 条", {
              count: formatNumber(preferences.messageLimitPerConnection),
            })}
          </Label>
          <div className="flex-1" />
          <Button variant="outline" size="sm" onClick={close} disabled={pending}>
            {t("取消")}
          </Button>
          <Button size="sm" onClick={() => void handleSave()} disabled={pending}>
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            {t("保存设置")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
