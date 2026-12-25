import type { TopicFilter } from "./types";
import { t } from "./i18n";

/**
 * 校验 MQTT topic filter（订阅与分类规则共用）。
 * 返回 null 表示合法；否则返回带位置的中文错误文案。
 *
 * 规则：
 * - 不能为空；不能包含空字符 U+0000；
 * - `#` 只能单独占一级，且必须是最后一级；
 * - `+` 只能单独占一级（可出现在任意一级）。
 */
export function validateTopicFilter(input: string): string | null {
  const filter = input.trim();
  if (filter.length === 0) return t("请输入 topic filter");
  if (filter.includes("\u0000")) return t("topic filter 不能包含空字符");
  // UTF-8 字节长度上限（MQTT 3.1.1 / 5 均为 65535 字节）
  try {
    if (new TextEncoder().encode(filter).length > 65535) {
      return t("topic filter 过长（最多 65535 字节）");
    }
  } catch {
    /* 忽略编码异常 */
  }

  const levels = filter.split("/");
  let offset = 0; // 当前 level 起点的 0-based 字符下标
  for (let i = 0; i < levels.length; i += 1) {
    const level = levels[i];
    const hashAt = level.indexOf("#");
    if (hashAt !== -1) {
      const pos = offset + hashAt + 1;
      if (level !== "#") {
        return t("第 {position} 个字符处：通配符 # 必须单独占据一级（例如 factory/#）", {
          position: pos,
        });
      }
      if (i !== levels.length - 1) {
        return t("第 {position} 个字符处：通配符 # 只能出现在最后一级", { position: pos });
      }
    }
    const plusAt = level.indexOf("+");
    if (plusAt !== -1) {
      const pos = offset + plusAt + 1;
      if (level !== "+") {
        return t(
          "第 {position} 个字符处：通配符 + 必须单独占据一级（例如 factory/+/state）",
          { position: pos },
        );
      }
      if (level.indexOf("+", plusAt + 1) !== -1) {
        return t("第 {position} 个字符处：通配符 + 必须单独占据一级", {
          position: offset + level.indexOf("+", plusAt + 1) + 1,
        });
      }
    }
    offset += level.length + 1;
  }
  return null;
}

/** 当前 topic 选择是否命中某条 topic。 */
export function matchesTopicSelection(
  topic: string,
  filter: TopicFilter | null,
): boolean {
  if (!filter) return true;
  if (filter.kind === "exact") return topic === filter.topic;
  // 组：包含该前缀本身以及其下全部子级
  return topic === filter.path || topic.startsWith(`${filter.path}/`);
}

/** topic 选择在界面/导出中的文本表示；组用 `path/#`。 */
export function topicFilterToText(filter: TopicFilter | null): string | null {
  if (!filter) return null;
  if (filter.kind === "exact") return filter.topic;
  return filter.path === "" ? "#" : `${filter.path}/#`;
}

/** 用于比较两个 topic 选择是否相同。 */
export function topicFilterKey(filter: TopicFilter | null): string {
  if (!filter) return "all";
  return filter.kind === "group" ? `g:${filter.path}` : `e:${filter.topic}`;
}

/* ---------- topic 树 ---------- */

export type TopicTreeNode = {
  /** 该层路径片段（原始字符串，可能为空串） */
  segment: string;
  /** 完整路径（由根到该节点的片段以 / 连接） */
  path: string;
  /** 恰好等于该路径的报文数 */
  selfCount: number;
  /** 该路径及全部子级的报文总数 */
  totalCount: number;
  children: TopicTreeNode[];
};

export type TopicTree = {
  roots: TopicTreeNode[];
  /** 不同的 topic 字符串数量 */
  distinctCount: number;
  /** 参与构建的报文总数 */
  totalMessages: number;
  /** 全部组节点（有子级的路径）数量 */
  groupCount: number;
};

type MutableNode = {
  segment: string;
  path: string;
  selfCount: number;
  children: Map<string, MutableNode>;
};

function finalizeNode(node: MutableNode): TopicTreeNode {
  const children = Array.from(node.children.values())
    .map(finalizeNode)
    .sort((a, b) => a.segment.localeCompare(b.segment, undefined, { numeric: true }));
  const totalCount =
    node.selfCount + children.reduce((sum, child) => sum + child.totalCount, 0);
  return {
    segment: node.segment,
    path: node.path,
    selfCount: node.selfCount,
    totalCount,
    children,
  };
}

/** 按 `/` 分层构建 topic 树；不生成虚构节点。 */
export function buildTopicTree(topics: string[]): TopicTree {
  const roots = new Map<string, MutableNode>();
  const seen = new Set<string>();

  for (const topic of topics) {
    seen.add(topic);
    const parts = topic.split("/");
    let level = roots;
    let path = "";
    let node: MutableNode | undefined;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      path = i === 0 ? part : `${path}/${part}`;
      let next = level.get(part);
      if (!next) {
        next = { segment: part, path, selfCount: 0, children: new Map() };
        level.set(part, next);
      }
      node = next;
      level = next.children;
    }
    if (node) node.selfCount += 1;
  }

  const finalizedRoots = Array.from(roots.values())
    .map(finalizeNode)
    .sort((a, b) => a.segment.localeCompare(b.segment, undefined, { numeric: true }));

  let groupCount = 0;
  const countGroups = (node: TopicTreeNode) => {
    if (node.children.length > 0) {
      groupCount += 1;
      node.children.forEach(countGroups);
    }
  };
  finalizedRoots.forEach(countGroups);

  return {
    roots: finalizedRoots,
    distinctCount: seen.size,
    totalMessages: topics.length,
    groupCount,
  };
}

/** 收集树中所有组节点（有子级的路径）。 */
export function collectGroupPaths(roots: TopicTreeNode[]): string[] {
  const out: string[] = [];
  const walk = (node: TopicTreeNode) => {
    if (node.children.length > 0) {
      out.push(node.path);
      node.children.forEach(walk);
    }
  };
  roots.forEach(walk);
  return out;
}

/** 树节点展示文案：空片段用 (空段) 占位避免视觉空白。 */
export function topicSegmentLabel(segment: string): string {
  return segment === "" ? t("(空段)") : segment;
}
