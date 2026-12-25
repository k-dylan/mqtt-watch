import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertTriangle,
  Braces,
  CheckCircle2,
  ChevronDown,
  Loader2,
  Send,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { formatClock, formatNumber } from "@/lib/format";
import {
  checkPublishDraft,
  parsePublishPayload,
  prettyPrintJsonPayload,
  validatePublishTopic,
  type PublishDraft,
} from "@/lib/publish";
import {
  clampSendPanelHeight,
  DEFAULT_SEND_PANEL_HEIGHT,
  loadSendPanelHeight,
  MAX_SEND_PANEL_HEIGHT,
  MIN_MESSAGE_LIST_HEIGHT,
  MIN_SEND_PANEL_HEIGHT,
  saveSendPanelHeight,
} from "@/lib/send-panel-prefs";
import { useApp } from "@/lib/store";
import type { PublishPayloadFormat } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useT, type MessageKey } from "@/lib/i18n";
import { JsonCode } from "./JsonCode";
import { SendPanelResizer } from "./SendPanelResizer";

const NO_CONNECTION = "__no_connected_service__";
/** Same ceiling as JsonCode: larger text stays plain and responsive. */
const JSON_HIGHLIGHT_MAX_CHARS = 300_000;

const FORMAT_OPTIONS: {
  value: PublishPayloadFormat;
  labelKey: MessageKey;
  placeholderKey: MessageKey;
}[] = [
  { value: "text", labelKey: "文本", placeholderKey: '例如：{"cmd":"ping"}' },
  { value: "hex", labelKey: "HEX", placeholderKey: "例如：48 65 6C 6C 6F" },
  { value: "base64", labelKey: "Base64", placeholderKey: "例如：aGVsbG8=" },
];

const QOS_TEXT: Record<0 | 1 | 2, MessageKey> = {
  0: "最多一次",
  1: "至少一次",
  2: "恰好一次",
};
const QOS_OPTIONS = ([0, 1, 2] as const).map((value) => ({
  value,
  labelKey: QOS_TEXT[value],
}));

type StatusTone = "hint" | "success" | "error" | "sending";

function statusIcon(tone: StatusTone) {
  if (tone === "success") return <CheckCircle2 className="size-3.5 shrink-0 text-primary" />;
  if (tone === "error") return <AlertTriangle className="size-3.5 shrink-0 text-destructive" />;
  if (tone === "sending") return <Loader2 className="size-3.5 shrink-0 animate-spin" />;
  return null;
}

/**
 * 底部可收起的报文发送区。它只负责手动单条发送：编辑默认值不会发出任何东西，
 * 只有点击「发送」才会调用后端。断线/重连中不排队、不自动补发。
 */
export function SendPanel() {
  const t = useT();
  const open = useApp((s) => s.sendPanelOpen);
  const draft = useApp((s) => s.sendDraft);
  const connections = useApp((s) => s.connections);
  const runtimes = useApp((s) => s.runtimes);
  const sending = useApp((s) => s.sendingPublish);
  const result = useApp((s) => s.sendResult);

  const [height, setHeight] = useState(loadSendPanelHeight);
  const [maxHeight, setMaxHeight] = useState(MAX_SEND_PANEL_HEIGHT);
  const panelRef = useRef<HTMLElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);

  const checked = useMemo(
    () => checkPublishDraft(draft),
    [draft.topic, draft.payload, draft.payloadFormat],
  );
  const topicError = useMemo(() => validatePublishTopic(draft.topic), [draft.topic]);
  const parsedPayload = useMemo(
    () => parsePublishPayload(draft.payloadFormat, draft.payload),
    [draft.payloadFormat, draft.payload],
  );
  const jsonHighlight = useMemo(() => {
    if (draft.payloadFormat !== "text") return null;
    if (draft.payload.length === 0 || draft.payload.length > JSON_HIGHLIGHT_MAX_CHARS) {
      return null;
    }
    try {
      JSON.parse(draft.payload);
      return draft.payload;
    } catch {
      return null;
    }
  }, [draft.payloadFormat, draft.payload]);

  const measureHeightLimit = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const list = panel.parentElement?.querySelector<HTMLElement>(
      ":scope > [data-message-list]",
    );
    if (!list) return;
    // Keep a fixed slice of the message list visible; the remaining height is
    // shared by the list and this panel, so the budget follows window/alert size.
    const nextMax = clampSendPanelHeight(
      panel.offsetHeight + list.offsetHeight - MIN_MESSAGE_LIST_HEIGHT,
    );
    setMaxHeight(nextMax);
    setHeight((previous) => clampSendPanelHeight(previous, nextMax));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (!panel) return;
    measureHeightLimit();
    const list = panel.parentElement?.querySelector<HTMLElement>(
      ":scope > [data-message-list]",
    );
    if (!list) return;
    const observer = new ResizeObserver(measureHeightLimit);
    observer.observe(list);
    window.addEventListener("resize", measureHeightLimit);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measureHeightLimit);
    };
  }, [open, measureHeightLimit]);

  useEffect(() => {
    if (open) saveSendPanelHeight(height);
  }, [height, open]);

  // Keep the transparent textarea and the highlighted copy at the same scroll
  // offset, including after the overlay is (re)mounted by an edit.
  useLayoutEffect(() => {
    if (!jsonHighlight || !open) return;
    const textarea = textareaRef.current;
    const highlight = highlightRef.current;
    if (!textarea || !highlight) return;
    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
  }, [jsonHighlight, open]);

  if (!open) return null;

  const displayHeight = clampSendPanelHeight(height, maxHeight);
  const connectedConnections = connections.filter(
    (connection) => runtimes[connection.id]?.status === "connected",
  );
  const selectedConnection = connections.find(
    (connection) => connection.id === draft.connectionId,
  );
  const selectedConnected =
    selectedConnection != null &&
    runtimes[selectedConnection.id]?.status === "connected";
  const canSend = selectedConnected && checked.ok && !sending;
  const payloadInvalid =
    !parsedPayload.ok || (topicError === null && !checked.ok);

  const targetLabel = selectedConnection
    ? `${selectedConnection.name || t("未命名服务")}${selectedConnected ? "" : t("（未连接）")}`
    : connectedConnections.length > 0
      ? t("选择已连接的服务")
      : t("没有已连接的服务");

  let status: { tone: StatusTone; text: string; title?: string };
  if (sending) {
    status = { tone: "sending", text: t("正在提交…，请等待连接回应") };
  } else if (!selectedConnection) {
    status = { tone: "hint", text: t("请选择已连接的服务") };
  } else if (!selectedConnected) {
    status = {
      tone: "error",
      text: t("服务「{name}」当前未连接，报文未发送。请先连接后再试。", {
        name: selectedConnection.name,
      }),
    };
  } else if (result) {
    status = {
      tone: result.kind === "success" ? "success" : "error",
      text: `${result.message} · ${formatClock(result.at)}`,
      title:
        result.kind === "success"
          ? t("只表示已交给当前连接，不代表 Broker 已确认；断线不补发。")
          : undefined,
    };
  } else if (topicError) {
    status = {
      tone: !draft.topic ? "hint" : "error",
      text: !draft.topic ? t("填写 Topic 后即可发送") : topicError,
    };
  } else if (!checked.ok) {
    status = { tone: "error", text: checked.error };
  } else {
    status = {
      tone: "hint",
      text: t("点击「发送」后才会交给连接；不排队，断线不补发"),
    };
  }

  const activeFormat =
    FORMAT_OPTIONS.find((option) => option.value === draft.payloadFormat) ??
    FORMAT_OPTIONS[0];

  const update = (patch: Partial<PublishDraft>) =>
    useApp.getState().updateSendDraft(patch);

  const applyHeight = (next: number) =>
    setHeight(clampSendPanelHeight(next, maxHeight));
  const resetHeight = () =>
    setHeight(clampSendPanelHeight(DEFAULT_SEND_PANEL_HEIGHT, maxHeight));
  const canFormatJson = draft.payloadFormat === "text" && !sending;

  const formatJson = () => {
    const formatted = prettyPrintJsonPayload(draft.payload);
    if (!formatted.ok) {
      toast.error(t("无法格式化 JSON"), { description: formatted.error });
      return;
    }
    update({ payload: formatted.text });
  };

  const syncHighlightScroll = () => {
    const textarea = textareaRef.current;
    const highlight = highlightRef.current;
    if (!textarea || !highlight) return;
    highlight.scrollTop = textarea.scrollTop;
    highlight.scrollLeft = textarea.scrollLeft;
  };

  return (
    <section
      id="send-panel"
      ref={panelRef}
      aria-label={t("发送报文")}
      style={{ height: displayHeight }}
      className="relative flex shrink-0 flex-col bg-surface"
    >
      <SendPanelResizer
        height={displayHeight}
        min={MIN_SEND_PANEL_HEIGHT}
        max={maxHeight}
        onChange={applyHeight}
        onReset={resetHeight}
      />

      <header className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-surface-2 px-3">
        <Send className="size-3.5 shrink-0 text-primary" />
        <h2 className="shrink-0 text-11-5 font-medium text-foreground">
          {t("发送报文")}
        </h2>
        <span className="hidden shrink-0 text-10 text-faint sm:inline">
          {t("手动发送 · 不排队 · 断线不补发")}
        </span>
        <div className="flex-1" />
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("收起发送报文区")}
          title={t("收起发送报文区（已填写内容会保留）")}
          onClick={() => useApp.getState().setSendPanelOpen(false)}
          className="relative z-30"
        >
          <ChevronDown className="size-3.5" />
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-3 pb-2 pt-2">
        <div className="flex shrink-0 flex-wrap items-end gap-x-2 gap-y-1.5">
          <div className="flex min-w-[110px] max-w-[210px] grow basis-[130px] flex-col gap-1">
            <span
              id="publish-target-label"
              className="text-10 font-medium leading-none text-muted-foreground"
            >
              {t("目标服务")}
            </span>
            <Select
              value={selectedConnected ? draft.connectionId : NO_CONNECTION}
              onValueChange={(value) => update({ connectionId: value })}
              disabled={sending || connectedConnections.length === 0}
            >
              <SelectTrigger
                aria-label={t("发送目标服务")}
                aria-describedby="publish-status"
                title={
                  selectedConnection
                    ? selectedConnected
                      ? t("发送到「{name}」", { name: selectedConnection.name })
                      : t("「{name}」当前未连接", { name: selectedConnection.name })
                    : t("选择已连接的服务")
                }
              >
                {targetLabel}
              </SelectTrigger>
              <SelectContent>
                {connectedConnections.map((connection) => (
                  <SelectItem key={connection.id} value={connection.id}>
                    {connection.name || t("未命名服务")}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex min-w-[180px] grow-[2] basis-[220px] flex-col gap-1">
            <label
              htmlFor="publish-topic"
              className="text-10 font-medium leading-none text-muted-foreground"
            >
              Topic
            </label>
            <Input
              id="publish-topic"
              value={draft.topic}
              onChange={(event) => update({ topic: event.target.value })}
              disabled={sending}
              aria-invalid={topicError && draft.topic.length > 0 ? true : undefined}
              aria-describedby="publish-status"
              placeholder={t("例如：factory/line-1/command")}
              spellCheck={false}
              autoComplete="off"
              className="h-8 font-mono text-11-5"
            />
          </div>

          <div className="flex w-[150px] shrink-0 flex-col gap-1">
            <span
              id="publish-qos-label"
              className="text-10 font-medium leading-none text-muted-foreground"
            >
              QoS
            </span>
            <Select
              value={String(draft.qos)}
              onValueChange={(value) =>
                update({ qos: Number(value) as 0 | 1 | 2 })
              }
              disabled={sending}
            >
              <SelectTrigger aria-label="QoS" aria-describedby="publish-status">
                {draft.qos} · {t(QOS_TEXT[draft.qos])}
              </SelectTrigger>
              <SelectContent>
                {QOS_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={String(option.value)}>
                    {option.value} · {t(option.labelKey)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex w-[82px] shrink-0 flex-col gap-1">
            <label
              htmlFor="publish-retain"
              className="text-10 font-medium leading-none text-muted-foreground"
            >
              Retain
            </label>
            <div className="flex h-8 items-center gap-1.5">
              <Switch
                id="publish-retain"
                checked={draft.retain}
                onCheckedChange={(retain) => update({ retain })}
                disabled={sending}
                aria-describedby="publish-status"
              />
              <span className="text-10-5 text-muted-foreground">
                {draft.retain ? t("保留") : t("不保留")}
              </span>
            </div>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-1">
          <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1">
            <label
              htmlFor="publish-payload"
              className="text-10 font-medium leading-none text-muted-foreground"
            >
              Payload
            </label>
            <div
              role="group"
              aria-label={t("Payload 输入格式")}
              className="inline-flex rounded-md border border-border bg-surface-2 p-px"
            >
              {FORMAT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={draft.payloadFormat === option.value}
                  disabled={sending}
                  onClick={() => useApp.getState().setSendPayloadFormat(option.value)}
                  className={cn(
                    "h-[22px] rounded px-2 text-10 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45 disabled:opacity-50",
                    draft.payloadFormat === option.value
                      ? "bg-surface text-foreground shadow-[0_1px_2px_rgba(8,22,18,0.1)]"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t(option.labelKey)}
                </button>
              ))}
            </div>
            <span className="min-w-0 max-w-[180px] truncate text-10 text-faint">
              {draft.payloadFormat === "text"
                ? t("按 UTF-8 编码原样发送")
                : draft.payloadFormat === "hex"
                  ? t("忽略空白，按字节解析")
                  : t("标准 Base64，可省略末尾填充")}
            </span>
            <Button
              variant="ghost"
              size="xs"
              disabled={!canFormatJson}
              title={
                draft.payloadFormat === "text"
                  ? t("把当前文本按 JSON 解析并缩进（会改变空白字符）")
                  : t("只有文本格式支持格式化 JSON")
              }
              onClick={formatJson}
              className="ml-auto h-[22px] gap-1 px-1.5 text-10 text-muted-foreground hover:text-foreground"
            >
              <Braces className="size-3" />
              {t("格式化 JSON")}
            </Button>
          </div>

          <div className="relative min-h-0 flex-1">
            {jsonHighlight !== null && (
              <div
                ref={highlightRef}
                aria-hidden="true"
                data-json-highlight=""
                className="pointer-events-none absolute inset-0 overflow-hidden rounded-md border border-transparent bg-[var(--input-bg)] px-2.5 py-1.5"
              >
                <JsonCode
                  text={jsonHighlight}
                  className="m-0 whitespace-pre text-11-5 leading-[1.55] text-foreground"
                />
              </div>
            )}
            <textarea
              ref={textareaRef}
              id="publish-payload"
              value={draft.payload}
              onChange={(event) => update({ payload: event.target.value })}
              onScroll={syncHighlightScroll}
              wrap={jsonHighlight !== null ? "off" : "soft"}
              disabled={sending}
              aria-invalid={payloadInvalid ? true : undefined}
              aria-describedby="publish-status"
              placeholder={t(activeFormat.placeholderKey)}
              spellCheck={false}
              autoComplete="off"
              className={cn(
                "relative z-10 h-full min-h-0 w-full resize-none rounded-md border border-input bg-[var(--input-bg)] px-2.5 py-1.5 font-mono text-11-5 leading-[1.55] text-foreground shadow-[inset_0_1px_2px_rgba(14,26,22,0.035)] outline-none transition-[border-color,box-shadow] placeholder:text-faint focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-60 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive/20",
                jsonHighlight !== null &&
                  "bg-transparent text-transparent caret-foreground selection:bg-primary/25 selection:text-transparent",
              )}
            />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div
            id="publish-status"
            role={status.tone === "error" ? "alert" : "status"}
            aria-live="polite"
            title={status.title}
            className={cn(
              "flex min-h-[16px] min-w-0 flex-1 items-center gap-1.5 text-10-5 leading-[1.524]",
              status.tone === "error"
                ? "text-destructive"
                : status.tone === "success"
                  ? "text-primary"
                  : "text-muted-foreground",
            )}
          >
            {statusIcon(status.tone)}
            <span className="min-w-0 truncate">{status.text}</span>
          </div>
          <span
            className="shrink-0 text-10 leading-none text-faint tabular-nums"
            title={t("将按当前格式解析为实际发送的字节数")}
          >
            {parsedPayload.ok
              ? t("{count} 字节", { count: formatNumber(parsedPayload.bytes.length) })
              : t("字节数 —")}
          </span>
          <Button
            className="h-8 min-w-[88px] shrink-0"
            disabled={!canSend}
            title={
              canSend
                ? t("发送到当前连接（不排队；掉线不补发）")
                : status.text
            }
            onClick={() => void useApp.getState().sendPublishDraft()}
          >
            {sending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Send className="size-3.5" />
            )}
            {sending ? t("发送中…") : t("发送")}
          </Button>
        </div>
      </div>
    </section>
  );
}
