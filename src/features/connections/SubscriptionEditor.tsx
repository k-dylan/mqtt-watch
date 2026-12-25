import { ListFilter, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Hint } from "@/components/simple-tooltip";
import { useT } from "@/lib/i18n";
import type { SubscriptionRow } from "./connection-form";
import { FieldError, SectionTitle } from "./ConnectionFormBits";

/** 「订阅」编辑区：topic filter + QoS 行、添加 / 删除与逐行错误。 */
export function SubscriptionEditor({
  rows,
  errors,
  count,
  locked,
  onUpdate,
  onAdd,
  onRemove,
}: {
  rows: SubscriptionRow[];
  errors: Record<string, string>;
  count: number;
  locked: boolean;
  onUpdate: (
    key: string,
    changes: Partial<Pick<SubscriptionRow, "filter" | "qos">>,
  ) => void;
  onAdd: () => void;
  onRemove: (key: string) => void;
}) {
  const t = useT();
  return (
    <section className="space-y-2" aria-labelledby="conn-section-sub">
      <SectionTitle
        id="conn-section-sub"
        icon={<ListFilter className="size-3.5" />}
        title={t("订阅")}
        hint={t("{count} 条订阅", { count })}
      />
      <p className="text-10-5 leading-relaxed text-muted-foreground">
        {locked
          ? t(
              "服务已连接：保存后新增、删除或修改 QoS 的订阅会立即发送给 broker，SUBACK 失败会在界面提示。",
            )
          : t("连接成功后会自动订阅下列全部 topic；修改后需重新保存。")}{" "}
        {t(
          "支持 + 单级通配与 # 多级通配（# 只能在最后一级），同一服务内 filter 不能重复；留空的订阅行不会保存。",
        )}
      </p>

      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-border-strong bg-surface-2 px-3 py-2 text-11 text-muted-foreground">
          {t("还没有订阅。保存后可在连接时自动订阅；也可以稍后回来添加。")}
        </div>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row, index) => {
            const err = errors[row.key];
            return (
              <div key={row.key}>
                <div className="grid grid-cols-[minmax(0,1fr)_92px_28px] items-center gap-1.5">
                  <Input
                    id={`sub-${row.key}`}
                    value={row.filter}
                    onChange={(event) => onUpdate(row.key, { filter: event.target.value })}
                    placeholder={
                      index === 0
                        ? t("例如 factory/+/state 或 alarm/#")
                        : t("topic filter")
                    }
                    aria-label={t("订阅 filter {index}", { index: index + 1 })}
                    aria-invalid={err ? true : undefined}
                    aria-describedby={err ? `sub-${row.key}-error` : undefined}
                    spellCheck={false}
                    autoComplete="off"
                    className="font-mono text-11-5"
                  />
                  <Select
                    value={String(row.qos)}
                    onValueChange={(value) =>
                      onUpdate(row.key, { qos: Number(value) as 0 | 1 | 2 })
                    }
                  >
                    <SelectTrigger
                      aria-label={t("订阅 {index} 的 QoS", { index: index + 1 })}
                      className="h-8 font-mono text-11"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="0">QoS 0</SelectItem>
                      <SelectItem value="1">QoS 1</SelectItem>
                      <SelectItem value="2">QoS 2</SelectItem>
                    </SelectContent>
                  </Select>
                  <Hint label={t("删除订阅")}>
                    <button
                      type="button"
                      aria-label={t("删除订阅 {index}", { index: index + 1 })}
                      onClick={() => onRemove(row.key)}
                      className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-destructive-soft hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/45"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </Hint>
                </div>
                {err && <FieldError id={`sub-${row.key}-error`}>{err}</FieldError>}
              </div>
            );
          })}
        </div>
      )}

      <Button type="button" size="xs" variant="outline" onClick={onAdd}>
        <Plus className="size-3" />
        {t("添加订阅")}
      </Button>
    </section>
  );
}
