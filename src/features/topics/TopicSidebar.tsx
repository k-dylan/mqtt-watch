import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CornerDownRight,
  Folder,
  Hash,
  ListTree,
  X,
} from "lucide-react";
import { Hint } from "@/components/simple-tooltip";
import { useApp } from "@/lib/store";
import { useTopicTree } from "@/hooks/useMessages";
import {
  collectGroupPaths,
  topicFilterToText,
  topicSegmentLabel,
  type TopicTreeNode,
} from "@/lib/topic-filter";
import type { TopicFilter } from "@/lib/types";
import { cn } from "@/lib/utils";
import { formatNumber } from "@/lib/format";
import { useT } from "@/lib/i18n";

const headerIconBtn =
  "inline-flex size-5 items-center justify-center rounded-[4px] text-muted-foreground outline-none transition-colors hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-35";

export function TopicSidebar({ width }: { width: number }) {
  const t = useT();
  const tree = useTopicTree();
  const topicFilter = useApp((s) => s.topicFilter);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const connectionName = useApp(
    (s) => s.connections.find((c) => c.id === s.connectionFilter)?.name,
  );
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const seenGroups = useRef<Set<string>>(new Set());

  const groupPaths = useMemo(() => collectGroupPaths(tree.roots), [tree]);
  const scopeName =
    connectionFilter === null ? t("全部服务") : connectionName ?? t("未知服务");

  // 大树默认只展开第一层：超过 80 个组节点时，新出现的深层组自动收起。
  useEffect(() => {
    const large = groupPaths.length > 80;
    const fresh: string[] = [];
    for (const path of groupPaths) {
      if (!seenGroups.current.has(path) && large && path.includes("/")) {
        fresh.push(path);
      }
    }
    seenGroups.current = new Set(groupPaths);
    if (fresh.length > 0) {
      setCollapsed((prev) => {
        const next = new Set(prev);
        for (const path of fresh) next.add(path);
        return next;
      });
    }
  }, [groupPaths]);

  const toggleNode = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const selectTopic = (filter: TopicFilter) => {
    useApp.getState().setTopicFilter(filter);
  };
  const clearTopic = () => {
    useApp.getState().setTopicFilter(null);
  };

  const filterText = topicFilterToText(topicFilter);

  return (
    <aside
      id="topics-pane"
      aria-label={t("Topic 列表")}
      style={{ width }}
      className="flex shrink-0 flex-col border-r border-border bg-panel"
    >
      <div className="flex shrink-0 items-start justify-between gap-1 px-3 pb-1.5 pt-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="text-11 font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              Topic
            </h2>
            <span className="text-10 tabular-nums text-faint">
              {t("{groups} 个 · {messages} 条", {
                groups: tree.distinctCount,
                messages: formatNumber(tree.totalMessages),
              })}
            </span>
          </div>
          <p
            className="mt-0.5 truncate text-11-5 font-medium text-foreground"
            title={t("当前范围：{name}", { name: scopeName })}
          >
            {scopeName}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
          <Hint label={t("展开全部 topic")}>
            <button
              type="button"
              aria-label={t("展开全部 topic")}
              disabled={groupPaths.length === 0}
              onClick={() => setCollapsed(new Set())}
              className={headerIconBtn}
            >
              <ChevronsUpDown className="size-3.5" />
            </button>
          </Hint>
          <Hint label={t("折叠全部 topic")}>
            <button
              type="button"
              aria-label={t("折叠全部 topic")}
              disabled={groupPaths.length === 0}
              onClick={() => setCollapsed(new Set(groupPaths))}
              className={headerIconBtn}
            >
              <ChevronsDownUp className="size-3.5" />
            </button>
          </Hint>
        </div>
      </div>

      <div className="shrink-0 px-2 pb-1.5">
        <button
          type="button"
          aria-pressed={topicFilter === null}
          onClick={clearTopic}
          className={cn(
            "flex h-[28px] w-full items-center gap-2 rounded-md px-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/40",
            topicFilter === null
              ? "bg-nav-active text-primary"
              : "text-foreground/90 hover:bg-nav-hover",
          )}
        >
          <ListTree className="size-3.5 shrink-0" />
          <span className="flex-1 truncate text-12 font-medium">{t("全部 topic")}</span>
          <span className="shrink-0 text-10 tabular-nums text-faint">
            {formatNumber(tree.totalMessages)}
          </span>
        </button>
      </div>

      {topicFilter !== null && filterText !== null && (
        <div className="shrink-0 px-3 pb-2">
          <div
            className="flex items-center gap-1 rounded-md border border-primary-border bg-primary-soft px-2 py-1 text-10-5 text-primary"
            title={t("当前 topic 筛选：{filter}", { filter: filterText })}
          >
            <Hash className="size-3 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-mono">{filterText}</span>
            <button
              type="button"
              aria-label={t("清除 topic 筛选")}
              onClick={clearTopic}
              className="-mr-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded text-primary/80 outline-none hover:bg-primary/15 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/45"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
      )}

      <div className="my-0.5 h-px shrink-0 bg-border/70" aria-hidden="true" />

      <div
        role="tree"
        aria-label={t("topic 树")}
        aria-multiselectable="false"
        className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3"
      >
        {tree.roots.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 px-3 py-9 text-center">
            <span className="flex size-8 items-center justify-center rounded-full bg-surface-2 text-faint">
              <ListTree className="size-4" />
            </span>
            <p className="text-11-5 font-medium text-muted-foreground">
              {t("当前范围还没有 topic")}
            </p>
            <p className="text-10-5 leading-relaxed text-faint">
              {t("收到报文后，这里会按 / 自动生成 topic 树。")}
            </p>
          </div>
        ) : (
          tree.roots.map((node) => (
            <TreeNodeRow
              key={node.path}
              node={node}
              depth={0}
              collapsed={collapsed}
              onToggle={toggleNode}
              onSelect={selectTopic}
              topicFilter={topicFilter}
            />
          ))
        )}
      </div>
    </aside>
  );
}

function TreeNodeRow({
  node,
  depth,
  collapsed,
  onToggle,
  onSelect,
  topicFilter,
}: {
  node: TopicTreeNode;
  depth: number;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  onSelect: (filter: TopicFilter) => void;
  topicFilter: TopicFilter | null;
}) {
  const t = useT();
  const hasChildren = node.children.length > 0;
  const isMixed = hasChildren && node.selfCount > 0;
  const isGroupSelected = topicFilter?.kind === "group" && topicFilter.path === node.path;
  const isExactSelected = topicFilter?.kind === "exact" && topicFilter.topic === node.path;
  const selected = hasChildren ? isGroupSelected : isExactSelected;
  const isCollapsed = collapsed.has(node.path);
  const indent = 4 + depth * 12;

  return (
    <div role="treeitem" aria-expanded={hasChildren ? !isCollapsed : undefined} aria-selected={selected} aria-level={depth + 1}>
      <div
        className={cn(
          "flex h-[27px] items-center rounded-md pr-1.5 transition-colors",
          selected ? "bg-nav-active text-primary" : "text-foreground/90 hover:bg-nav-hover",
        )}
        style={{ paddingLeft: indent }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={
              isCollapsed
                ? t("展开 {path}", { path: node.path })
                : t("收起 {path}", { path: node.path })
            }
            onClick={() => onToggle(node.path)}
            className="flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
          >
            {isCollapsed ? (
              <ChevronRight className="size-3.5" />
            ) : (
              <ChevronDown className="size-3.5" />
            )}
          </button>
        ) : (
          <span className="size-4 shrink-0" aria-hidden="true" />
        )}
        <button
          type="button"
          title={
            hasChildren
              ? t("{path}（含子级，共 {count} 条）", {
                  path: node.path,
                  count: node.totalCount,
                })
              : node.path
          }
          onClick={() =>
            onSelect(
              hasChildren
                ? { kind: "group", path: node.path }
                : { kind: "exact", topic: node.path },
            )
          }
          className={cn(
            "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm pl-0.5 pr-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
            hasChildren ? "text-11-5" : "text-11",
          )}
        >
          {hasChildren ? (
            <Folder
              className={cn(
                "size-3.5 shrink-0",
                selected ? "text-primary" : "text-muted-foreground/80",
              )}
            />
          ) : (
            <Hash
              className={cn(
                "size-3.5 shrink-0",
                selected ? "text-primary" : "text-muted-foreground/70",
              )}
            />
          )}
          <span
            className={cn(
              "truncate",
              hasChildren ? "font-medium" : "font-mono",
              selected && "font-semibold",
            )}
          >
            {topicSegmentLabel(node.segment)}
          </span>
          <span
            className={cn(
              "ml-auto shrink-0 pl-1.5 text-10 tabular-nums",
              selected ? "text-primary/80" : "text-faint",
            )}
          >
            {formatNumber(hasChildren ? node.totalCount : node.selfCount)}
          </span>
        </button>
      </div>

      {hasChildren && !isCollapsed && (
        <div role="group">
          {isMixed && (
            <button
              type="button"
              role="treeitem"
              aria-selected={isExactSelected}
              aria-level={depth + 2}
              onClick={() => onSelect({ kind: "exact", topic: node.path })}
              style={{ paddingLeft: indent + 20, paddingRight: 6 }}
              className={cn(
                "flex h-[24px] w-full items-center gap-1.5 rounded-md text-left text-11 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45",
                isExactSelected
                  ? "bg-nav-active font-medium text-primary"
                  : "text-muted-foreground hover:bg-nav-hover hover:text-foreground",
              )}
            >
              <CornerDownRight className="size-3 shrink-0 opacity-70" />
              <span className="truncate">{t("仅本级")}</span>
              <span
                className={cn(
                  "ml-auto shrink-0 pl-1.5 text-10 tabular-nums",
                  isExactSelected ? "text-primary/80" : "text-faint",
                )}
              >
                {formatNumber(node.selfCount)}
              </span>
            </button>
          )}
          {node.children.map((child) => (
            <TreeNodeRow
              key={child.path}
              node={child}
              depth={depth + 1}
              collapsed={collapsed}
              onToggle={onToggle}
              onSelect={onSelect}
              topicFilter={topicFilter}
            />
          ))}
        </div>
      )}
    </div>
  );
}
