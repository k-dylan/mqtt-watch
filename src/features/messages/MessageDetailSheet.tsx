import { useState } from "react";
import {
  AlertTriangle,
  Binary,
  Braces,
  Copy,
  FileText,
  Workflow,
} from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Hint } from "@/components/simple-tooltip";
import { useApp } from "@/lib/store";
import { copyWithToast } from "@/lib/clipboard";
import { getPayloadView } from "@/lib/payload";
import { formatBytes, formatDateTime, formatNumber } from "@/lib/format";
import { withAlpha } from "@/lib/category-colors";
import { cn } from "@/lib/utils";
import type {
  Category,
  MessageDto,
  PayloadSource,
  PayloadViewKind,
  ProcessorKind,
} from "@/lib/types";
import { JsonCode } from "./JsonCode";

const PROC_LABEL: Record<ProcessorKind, string> = {
  gzip: "gzip 解压",
  base64: "Base64 解码",
  hex: "HEX 转字节",
};

const QOS_TEXT: Record<0 | 1 | 2, string> = {
  0: "最多一次",
  1: "至少一次",
  2: "恰好一次",
};

const VIEW_OPTIONS: {
  value: PayloadViewKind;
  label: string;
  icon: typeof FileText;
}[] = [
  { value: "text", label: "文本", icon: FileText },
  { value: "json", label: "JSON", icon: Braces },
  { value: "hex", label: "HEX", icon: Binary },
];

export function MessageDetailSheet({
  onNavigate,
}: {
  onNavigate: (delta: number) => void;
}) {
  const detailOpen = useApp((s) => s.detailOpen);
  const message = useApp((s) =>
    s.selectedMessageId == null
      ? null
      : s.messages.find((m) => m.id === s.selectedMessageId) ?? null,
  );

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable)
    ) {
      return;
    }
    // 用户正在划选文本时不抢方向键
    const selection = window.getSelection();
    if (selection && selection.toString().length > 0) return;
    event.preventDefault();
    event.stopPropagation();
    onNavigate(event.key === "ArrowDown" ? 1 : -1);
  };

  return (
    <Sheet
      open={detailOpen}
      onOpenChange={(open) => {
        if (!open) useApp.getState().closeDetail();
      }}
    >
      <SheetContent
        aria-describedby="message-detail-desc"
        onKeyDown={handleKeyDown}
        className="bg-surface"
      >
        {message ? (
          <DetailBody key={`${message.id}:${message.processingStatus}`} message={message} />
        ) : (
          <>
            <SheetTitle className="sr-only">报文详情</SheetTitle>
            <SheetDescription id="message-detail-desc" className="sr-only">
              报文详情
            </SheetDescription>
            <div className="flex flex-1 items-center justify-center px-6 text-center text-[12px] leading-relaxed text-muted-foreground">
              该报文已不在当前缓冲区中，可能已因上限淘汰或被清空。
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function DetailBody({ message }: { message: MessageDto }) {
  const connections = useApp((s) => s.connections);
  const categories = useApp((s) => s.categories);

  const connection = connections.find((c) => c.id === message.connectionId);
  const connectionName = connection?.name || message.connectionId;
  const chain = connection?.processingChain ?? [];
  const chainText = chain.map((step) => PROC_LABEL[step.kind]).join(" → ");
  const cats = message.categoryIds
    .map((id) => categories.find((c) => c.id === id))
    .filter((c): c is Category => Boolean(c));

  const [source, setSource] = useState<PayloadSource>(() =>
    message.processingStatus === "ok" ? "processed" : "original",
  );
  const [viewChoice, setViewChoice] = useState<"auto" | PayloadViewKind>("auto");

  const view = getPayloadView(message, source);
  const effectiveView: PayloadViewKind = view
    ? viewChoice === "auto"
      ? view.defaultView
      : viewChoice
    : "hex";

  const handleSource = (next: PayloadSource) => {
    if (next === source) return;
    setSource(next);
    setViewChoice("auto");
  };

  const statusBadge =
    message.processingStatus === "ok"
      ? { label: "处理成功", cls: "border-primary-border bg-primary-soft text-primary" }
      : message.processingStatus === "error"
        ? {
            label: "处理失败",
            cls: "border-destructive-border bg-destructive-soft text-destructive",
          }
        : { label: "未配置处理链", cls: "border-border bg-surface-2 text-muted-foreground" };

  const copyViewText = view
    ? effectiveView === "json" && view.json
      ? view.json.pretty
      : effectiveView === "hex"
        ? view.hex
        : view.text
    : null;
  const copyViewAria =
    effectiveView === "json"
      ? "复制格式化 JSON"
      : effectiveView === "hex"
        ? "复制 HEX 文本"
        : "复制当前文本";
  const copyViewToastLabel =
    effectiveView === "json" ? "格式化 JSON" : effectiveView === "hex" ? " HEX 文本" : "当前文本";

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 头部：标签 + topic + 分类/处理状态 */}
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-5 pb-3.5 pt-4 pr-12">
        <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          <FileText className="size-3.5" />
          报文详情
          <span className="ml-1 rounded bg-surface-3 px-1.5 py-px font-mono text-[10px] font-medium normal-case tracking-normal text-muted-foreground">
            #{message.id}
          </span>
        </div>
        <SheetTitle className="break-all font-mono text-[14px] font-semibold leading-snug tracking-tight text-foreground">
          {message.topic || "(空 topic)"}
        </SheetTitle>
        <SheetDescription id="message-detail-desc" className="sr-only">
          报文 #{message.id} 的完整属性、处理后与原始来源切换，以及文本 / JSON / HEX 视图。
        </SheetDescription>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
          {cats.length === 0 ? (
            <span className="inline-flex h-[20px] items-center rounded-full border border-border bg-surface-2 px-2 text-[10px] text-faint">
              未分类
            </span>
          ) : (
            cats.map((cat) => (
              <span
                key={cat.id}
                className="inline-flex h-[20px] items-center gap-1 rounded-full border px-2 text-[10.5px] text-foreground/90"
                style={{
                  backgroundColor: withAlpha(cat.color, "1f"),
                  borderColor: withAlpha(cat.color, "55"),
                }}
              >
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: cat.color }}
                />
                {cat.name}
              </span>
            ))
          )}
          <span
            className={cn(
              "inline-flex h-[20px] items-center rounded-full border px-2 text-[10px] font-medium",
              statusBadge.cls,
            )}
          >
            {statusBadge.label}
          </span>
        </div>
      </div>

      {/* 正文 */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
        <dl className="grid grid-cols-2 gap-x-5 gap-y-2.5">
          <Prop label="接收时间">
            <span className="font-mono text-[11px] tabular-nums">
              {formatDateTime(message.receivedAt)}
            </span>
          </Prop>
          <Prop label="连接">
            <span className="block truncate" title={connectionName}>
              {connectionName}
            </span>
          </Prop>
          <Prop label="序号">
            <span className="font-mono text-[11px]">#{message.id}</span>
          </Prop>
          <Prop label="QoS">
            <span>
              {message.qos} · {QOS_TEXT[message.qos]}
            </span>
          </Prop>
          <Prop label="Retain">
            <span>{message.retain ? "是（保留消息）" : "否"}</span>
          </Prop>
          <Prop label="原始字节">
            <span className="tabular-nums">
              {formatNumber(message.payloadBytes)} 字节
              {message.payloadBytes >= 1024
                ? `（${formatBytes(message.payloadBytes)}）`
                : ""}
            </span>
          </Prop>
          <Prop label="分类" className="col-span-2">
            {cats.length === 0 ? (
              <span className="text-muted-foreground">未分类</span>
            ) : (
              <span className="flex flex-wrap gap-x-2 gap-y-1">
                {cats.map((cat) => (
                  <span key={cat.id} className="inline-flex items-center gap-1">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: cat.color }}
                    />
                    {cat.name}
                  </span>
                ))}
              </span>
            )}
          </Prop>
          <Prop label="处理" className="col-span-2">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-[11px] text-foreground">
                {chain.length > 0 ? chainText : "未配置处理链"}
              </span>
              {message.processingStatus === "ok" && message.processedPayloadBytes != null && (
                <span className="text-[10.5px] text-muted-foreground">
                  · 处理后 {formatNumber(message.processedPayloadBytes)} 字节
                </span>
              )}
            </span>
          </Prop>
        </dl>

        {message.processingStatus === "error" && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-destructive-border bg-destructive-soft px-3 py-2.5 text-destructive">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-[11.5px] font-medium">
                报文处理失败，已回退显示原始 payload
              </p>
              <p className="mt-0.5 break-words whitespace-pre-wrap text-[11px] leading-relaxed opacity-90 select-text">
                {message.processingError ?? "处理链执行失败（未返回具体原因）"}
              </p>
              {chain.length > 0 && (
                <p className="mt-1 text-[10.5px] opacity-75">处理链：{chainText}</p>
              )}
            </div>
          </div>
        )}

        {/* 来源 + 视图切换 */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {message.processingStatus === "ok" ? (
              <div
                role="group"
                aria-label="Payload 来源"
                className="inline-flex items-center rounded-md border border-border bg-surface-2 p-0.5"
              >
                <SegButton
                  active={source === "processed"}
                  onClick={() => handleSource("processed")}
                >
                  处理后
                </SegButton>
                <SegButton
                  active={source === "original"}
                  onClick={() => handleSource("original")}
                >
                  原始
                </SegButton>
              </div>
            ) : (
              <span className="inline-flex h-[30px] items-center gap-1.5 rounded-md border border-border bg-surface-2 px-2.5 text-[10.5px] text-muted-foreground">
                <Workflow className="size-3" />
                {message.processingStatus === "error"
                  ? "原始 payload（处理失败回退）"
                  : "原始 payload"}
              </span>
            )}
            {message.processingStatus === "ok" && source === "original" && (
              <span className="text-[10px] text-faint">正在查看未处理的原始字节</span>
            )}
          </div>

          <div
            role="group"
            aria-label="Payload 视图"
            className="inline-flex items-center rounded-md border border-border bg-surface-2 p-0.5"
          >
            {VIEW_OPTIONS.map((option) => {
              const Icon = option.icon;
              return (
                <SegButton
                  key={option.value}
                  active={effectiveView === option.value}
                  onClick={() => setViewChoice(option.value)}
                  icon={<Icon className="size-3" />}
                >
                  {option.label}
                </SegButton>
              );
            })}
          </div>
        </div>

        {/* Payload 面板 */}
        <div className="mt-2 overflow-hidden rounded-lg border border-border bg-code-bg">
          <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-surface-2/50 px-3 py-1.5">
            <span className="font-mono text-[10px] tracking-wide text-faint">
              {effectiveView === "json"
                ? "JSON · 格式化"
                : effectiveView === "text"
                  ? "TEXT · UTF-8"
                  : "HEX · 字节视图"}
            </span>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] tabular-nums text-faint">
                {view ? `${formatNumber(view.byteLength)} 字节` : "—"}
              </span>
              <Hint label={copyViewAria} side="top">
                <button
                  type="button"
                  aria-label={copyViewAria}
                  disabled={!copyViewText}
                  onClick={() => {
                    if (copyViewText) void copyWithToast(copyViewText, copyViewToastLabel);
                  }}
                  className="inline-flex size-6 items-center justify-center rounded-[5px] text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-40"
                >
                  <Copy className="size-3.5" />
                </button>
              </Hint>
            </div>
          </div>

          <div className="max-h-[42vh] min-h-[132px] overflow-auto p-3">
            {!view ? (
              <p className="text-[11.5px] text-muted-foreground">没有可显示的 payload。</p>
            ) : effectiveView === "json" ? (
              view.json ? (
                <JsonCode text={view.json.pretty} />
              ) : (
                <ViewFallback
                  message="当前来源不是合法 JSON，无法格式化。"
                  hint={
                    view.text !== null
                      ? "可切换到文本视图查看原文，或使用 HEX 视图查看字节。"
                      : "原始内容不是合法 UTF-8 文本，请使用 HEX 视图查看字节。"
                  }
                  actionLabel={view.text !== null ? "改用文本视图" : "改用 HEX 视图"}
                  onAction={() => setViewChoice(view.text !== null ? "text" : "hex")}
                />
              )
            ) : effectiveView === "text" ? (
              view.text !== null ? (
                view.text.length === 0 ? (
                  <p className="font-mono text-[11.5px] text-faint">（空 payload，0 字节）</p>
                ) : (
                  <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.65] text-foreground/90">
                    {view.text}
                  </pre>
                )
              ) : (
                <ViewFallback
                  message="当前来源不是合法 UTF-8 文本，无法按文本显示。"
                  hint="原始字节可能包含二进制内容，请使用 HEX 视图查看。"
                  actionLabel="改用 HEX 视图"
                  onAction={() => setViewChoice("hex")}
                />
              )
            ) : view.byteLength === 0 ? (
              <p className="font-mono text-[11.5px] text-faint">（空 payload，0 字节）</p>
            ) : (
              <>
                <pre className="whitespace-pre font-mono text-[11px] leading-[1.7] text-foreground/85">
                  {view.hex}
                </pre>
                {view.hexTruncated && (
                  <p className="mt-2 border-t border-border/70 pt-2 text-[10.5px] leading-relaxed text-faint">
                    仅显示前 65,536 字节，共 {formatNumber(view.byteLength)} 字节。完整内容可通过「复制原始
                    Base64」获取。
                  </p>
                )}
              </>
            )}
          </div>
        </div>

        <p className="mt-2 text-[10px] leading-relaxed text-faint">
          {effectiveView === "json"
            ? "JSON 已按 2 空格缩进格式化；复制按钮可复制格式化文本。"
            : effectiveView === "hex"
              ? "HEX 按字节显示（偏移 · 十六进制 · ASCII）；原始字节不会因处理或查看而改变。"
              : "文本按 UTF-8 严格解码；不可解码的字节会提示并建议使用 HEX 视图。"}
        </p>
      </div>

      {/* 底部复制操作 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-surface-2/70 px-5 py-3">
        <Button
          size="sm"
          variant="outline"
          onClick={() => void copyWithToast(message.topic, " topic")}
        >
          <Copy className="size-3" />
          复制 topic
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!view || view.text === null}
          title={
            view && view.text !== null
              ? "复制当前来源的 UTF-8 文本"
              : "当前来源不是合法 UTF-8 文本，可复制原始 Base64 或使用 HEX 视图的复制按钮"
          }
          onClick={() => {
            if (view?.text != null) void copyWithToast(view.text, "文本");
          }}
        >
          <Copy className="size-3" />
          复制文本
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void copyWithToast(message.payloadBase64, "原始 Base64")}
        >
          <Copy className="size-3" />
          复制原始 Base64
        </Button>
        <span className="ml-auto hidden text-[10px] text-faint sm:inline">↑ ↓ 切换报文</span>
      </div>
    </div>
  );
}

function Prop({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <dt className="text-[10px] font-medium tracking-[0.04em] text-faint">{label}</dt>
      <dd className="mt-0.5 break-words text-[11.5px] leading-snug text-foreground">
        {children}
      </dd>
    </div>
  );
}

function SegButton({
  active,
  onClick,
  children,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  icon?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded-[5px] px-2 text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45",
        active
          ? "bg-primary-soft font-medium text-primary shadow-[inset_0_0_0_1px_var(--primary-border)]"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function ViewFallback({
  message,
  hint,
  actionLabel,
  onAction,
}: {
  message: string;
  hint: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-1.5 py-6 text-center">
      <p className="text-[11.5px] font-medium text-foreground">{message}</p>
      <p className="max-w-[320px] text-[10.5px] leading-relaxed text-muted-foreground">{hint}</p>
      <Button size="xs" variant="outline" className="mt-1" onClick={onAction}>
        {actionLabel}
      </Button>
    </div>
  );
}
