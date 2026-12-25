import {
  ChevronDown,
  Radio,
  Settings,
} from "lucide-react";
import { BrandMark } from "@/components/BrandMark";
import { Hint } from "@/components/simple-tooltip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useApp } from "@/lib/store";
import { useT } from "@/lib/i18n";
import { groupConnectionsByRuntime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ThemePreference } from "@/lib/types";
import { THEME_OPTIONS } from "@/lib/theme-options";

export function AppBar() {
  const t = useT();
  const connections = useApp((s) => s.connections);
  const runtimes = useApp((s) => s.runtimes);

  const connectionGroups = groupConnectionsByRuntime(connections, runtimes);
  const connectedCount = connectionGroups.connected.length;
  const reconnectingCount = connectionGroups.reconnecting.length;

  return (
    <header className="appbar-grain flex h-11 shrink-0 items-center gap-2.5 border-b border-border px-3">
      <div className="flex shrink-0 items-center gap-2">
        <BrandMark className="size-6" />
        <span className="text-13 font-semibold tracking-[-0.01em] text-foreground">
          MQTT Watch
        </span>
        <span className="hidden text-10-5 tracking-wide text-faint sm:inline">
          {t("MQTT 观察器")}
        </span>
      </div>

      <div className="mx-1 h-5 w-px bg-border" aria-hidden="true" />

      <div
        aria-current="page"
        className="flex h-full shrink-0 items-center gap-1.5 border-b-2 border-primary px-1.5 text-12 font-medium text-foreground"
      >
        <Radio className="size-3.5 text-primary" />
        {t("报文监听")}
      </div>

      <div className="flex-1" />

      {connections.length > 0 && (
        <div
          className="flex shrink-0 items-center gap-2 rounded-full border border-border bg-surface/70 px-2.5 py-[3px] text-10-5 text-muted-foreground"
          title={t("{connected} 个服务已连接，共 {total} 个服务", {
            connected: connectedCount,
            total: connections.length,
          })}
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 rounded-full",
              connectedCount > 0
                ? "bg-[var(--status-connected)]"
                : "bg-[var(--status-offline)]",
            )}
          />
          <span className="tabular-nums">
            {t("{connected}/{total} 已连接", {
              connected: connectedCount,
              total: connections.length,
            })}
          </span>
          {reconnectingCount > 0 && (
            <span className="tabular-nums text-warn">
              {t("· {count} 重连中", { count: reconnectingCount })}
            </span>
          )}
        </div>
      )}

      <ThemeMenu />

      <Hint label={t("设置")}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("设置")}
          onClick={() => useApp.getState().openSettingsDialog()}
        >
          <Settings className="size-4" />
        </Button>
      </Hint>
    </header>
  );
}

function ThemeMenu() {
  const t = useT();
  const theme = useApp((s) => s.preferences.theme);
  const current = THEME_OPTIONS.find((option) => option.value === theme) ?? THEME_OPTIONS[0];
  const Icon = current.icon;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 gap-1.5 px-2 text-11-5 text-muted-foreground hover:text-foreground"
          aria-label={t("主题：{name}", { name: t(current.labelKey) })}
        >
          <Icon className="size-3.5" />
          <span className="hidden md:inline">{t(current.labelKey)}</span>
          <ChevronDown className="size-3 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[178px]">
        <DropdownMenuLabel>{t("外观主题")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={theme}
          onValueChange={(value) =>
            void useApp.getState().setTheme(value as ThemePreference)
          }
        >
          {THEME_OPTIONS.map((option) => {
            const OptionIcon = option.icon;
            return (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <OptionIcon className="size-3.5 text-muted-foreground" />
                {t(option.labelKey)}
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
