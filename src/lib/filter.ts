import { getSearchText } from "./payload";
import { matchesTopicSelection } from "./topic-filter";
import type { CategoryMode, MessageDto, TopicFilter } from "./types";

export type FilterState = {
  connectionFilter: string | null;
  topicFilter: TopicFilter | null;
  categoryMode: CategoryMode;
  categoryIds: string[];
  keyword: string;
};

export const EMPTY_FILTERS: FilterState = {
  connectionFilter: null,
  topicFilter: null,
  categoryMode: "all",
  categoryIds: [],
  keyword: "",
};

/**
 * 连接、topic、分类、关键字之间为 AND；多个自定义分类取并集。
 * 排序保持入参顺序（报文按 id 升序）。
 */
export function filterMessages(
  messages: MessageDto[],
  filters: FilterState,
): MessageDto[] {
  const keyword = filters.keyword.trim().toLowerCase();
  const categorySet =
    filters.categoryMode === "custom" ? new Set(filters.categoryIds) : null;
  const { connectionFilter, topicFilter, categoryMode } = filters;

  // 无筛选条件时直接复用原数组，避免每批新报文都做无谓的全量拷贝。
  if (
    connectionFilter === null &&
    topicFilter === null &&
    categoryMode === "all" &&
    keyword.length === 0
  ) {
    return messages;
  }

  return messages.filter((msg) => {
    if (connectionFilter !== null && msg.connectionId !== connectionFilter) {
      return false;
    }
    if (topicFilter !== null && !matchesTopicSelection(msg.topic, topicFilter)) {
      return false;
    }
    if (categoryMode === "uncategorized") {
      if (msg.categoryIds.length > 0) return false;
    } else if (categorySet) {
      if (categorySet.size === 0) return false;
      if (!msg.categoryIds.some((id) => categorySet.has(id))) return false;
    }
    if (keyword.length > 0 && !getSearchText(msg).includes(keyword)) {
      return false;
    }
    return true;
  });
}

/** 当前连接范围（左侧选择）下的报文；不受 topic/分类/关键字影响。 */
export function scopedMessages(
  messages: MessageDto[],
  connectionFilter: string | null,
): MessageDto[] {
  if (connectionFilter === null) return messages;
  return messages.filter((m) => m.connectionId === connectionFilter);
}

/**
 * 「回到最新」的未跟随新报文计数：离开底部时的基线 id 之后、当前仍可见的报文数。
 * visible 已经过每连接上限裁剪，因此结果不会超过当前可见条数（也不会超过每连接上限）。
 */
export function countUnseenMessages(
  visible: MessageDto[],
  baselineId: number,
): number {
  let count = 0;
  for (const message of visible) {
    if (message.id > baselineId) count += 1;
  }
  return count;
}
