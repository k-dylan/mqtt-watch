import { useMemo } from "react";
import { cn } from "@/lib/utils";

type Token = { text: string; cls: string };

const TOKEN_RE =
  /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

function pushPlain(out: Token[], text: string): void {
  if (!text) return;
  const parts = text.split(/([{}\[\],:])/g);
  for (const part of parts) {
    if (!part) continue;
    const isPunct = part.length === 1 && "{}[],:".includes(part);
    out.push({ text: part, cls: isPunct ? "text-code-punct" : "" });
  }
}

function tokenize(code: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(code)) !== null) {
    const index = match.index ?? 0;
    if (index > last) pushPlain(out, code.slice(last, index));
    const full = match[0];
    const str = match[1];
    const colon = match[2];
    const literal = match[3];
    if (str !== undefined) {
      if (colon) {
        out.push({ text: str, cls: "text-code-key" });
        out.push({ text: colon, cls: "text-code-punct" });
      } else {
        out.push({ text: str, cls: "text-code-string" });
      }
    } else if (literal !== undefined) {
      out.push({ text: full, cls: "text-code-literal" });
    } else {
      out.push({ text: full, cls: "text-code-number" });
    }
    last = index + full.length;
  }
  if (last < code.length) pushPlain(out, code.slice(last));
  return out;
}

/** 格式化 JSON 的轻量语法高亮（超大文本降级为纯文本）。 */
export function JsonCode({ text, className }: { text: string; className?: string }) {
  const tokens = useMemo<Token[] | null>(() => {
    if (text.length > 300_000) return null;
    return tokenize(text);
  }, [text]);

  if (!tokens) {
    return (
      <pre
        className={cn(
          "whitespace-pre font-mono text-[11.5px] leading-[1.65] text-foreground/90",
          className,
        )}
      >
        {text}
      </pre>
    );
  }

  return (
    <pre
      className={cn(
        "whitespace-pre font-mono text-[11.5px] leading-[1.65] text-foreground/90",
        className,
      )}
    >
      {tokens.map((token, index) => (
        <span key={index} className={token.cls || undefined}>
          {token.text}
        </span>
      ))}
    </pre>
  );
}
