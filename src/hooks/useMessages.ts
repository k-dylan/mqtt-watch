import { useMemo } from "react";
import { useApp } from "@/lib/store";
import { filterMessages, scopedMessages } from "@/lib/filter";
import { buildTopicTree, type TopicTree } from "@/lib/topic-filter";
import type { MessageDto } from "@/lib/types";

/** 当前筛选（连接 ∧ topic ∧ 分类 ∧ 关键字）后的可见报文，按 id 升序。 */
export function useVisibleMessages(): MessageDto[] {
  const messages = useApp((s) => s.messages);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const topicFilter = useApp((s) => s.topicFilter);
  const categoryMode = useApp((s) => s.categoryMode);
  const categoryIds = useApp((s) => s.categoryIds);
  const keyword = useApp((s) => s.keyword);

  return useMemo(
    () =>
      filterMessages(messages, {
        connectionFilter,
        topicFilter,
        categoryMode,
        categoryIds,
        keyword,
      }),
    [messages, connectionFilter, topicFilter, categoryMode, categoryIds, keyword],
  );
}

/** 当前连接范围（左侧服务选择）内的报文，不受 topic/分类/关键字影响。 */
export function useScopedMessages(): MessageDto[] {
  const messages = useApp((s) => s.messages);
  const connectionFilter = useApp((s) => s.connectionFilter);
  return useMemo(
    () => scopedMessages(messages, connectionFilter),
    [messages, connectionFilter],
  );
}

/** 当前连接范围内按 topic 聚合出的 topic 树。 */
export function useTopicTree(): TopicTree {
  const scoped = useScopedMessages();
  return useMemo(() => buildTopicTree(scoped.map((m) => m.topic)), [scoped]);
}
