import { useMemo } from "react";
import { Columns3 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  COMPACT_HIDDEN_COLUMNS,
  OPTIONAL_MESSAGE_COLUMNS,
} from "./message-columns";
import type { MessageColumnControls } from "./useMessageColumns";
import { useT } from "@/lib/i18n";

/**
 * 「列设置」菜单：逐列切换显示/隐藏，并提供精简显示与恢复默认。
 * 复选菜单项阻止 Radix 默认关闭，用户可以连续勾选多列。
 */
export function MessageColumnSettings({
  hiddenColumns,
  toggleColumn,
  showAllColumns,
  showCompactColumns,
}: MessageColumnControls) {
  const t = useT();
  const hidden = useMemo(() => new Set(hiddenColumns), [hiddenColumns]);
  const compactActive =
    hiddenColumns.length === COMPACT_HIDDEN_COLUMNS.length &&
    COMPACT_HIDDEN_COLUMNS.every((column) => hidden.has(column));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 gap-1 px-2"
          aria-label={t("列设置")}
          title={t("选择报文列表要显示的列")}
        >
          <Columns3 className="size-3.5" />
          {t("列设置")}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel>{t("显示列")}</DropdownMenuLabel>
        {OPTIONAL_MESSAGE_COLUMNS.map((column) => (
          <DropdownMenuCheckboxItem
            key={column.id}
            checked={!hidden.has(column.id)}
            onCheckedChange={() => toggleColumn(column.id)}
            onSelect={(event) => event.preventDefault()}
          >
            {t(column.labelKey)}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={showCompactColumns}
          disabled={compactActive}
        >
          <span className="flex flex-col gap-0.5">
            <span>{t("精简显示")}</span>
            <span className="text-10 text-faint">{t("时间 + Topic + Payload")}</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={showAllColumns}
          disabled={hiddenColumns.length === 0}
        >
          {t("恢复默认列")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <div className="px-2 pb-1 pt-0.5 text-10 text-faint">
          {t("Topic 列始终显示")}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
