import { useEffect, useMemo, useState } from "react";
import { countUnseenMessages } from "@/lib/filter";
import { useApp } from "@/lib/store";
import { topicFilterKey } from "@/lib/topic-filter";
import type { MessageDto } from "@/lib/types";

export type FollowLatest = {
  /** 是否自动跟随最新（在底部）。 */
  follow: boolean;
  /** 离开底部后，当前可见结果中 id 大于离开时基线的条数（受裁剪约束）。 */
  unseenCount: number;
  /** 筛选签名：传给 MessageTable，筛选变化时重置滚动。 */
  filterSignature: string;
  onLeaveBottom: (maxId: number) => void;
  onReachBottom: () => void;
  onReturnToLatest: () => void;
};

/**
 * 自动跟随 / 「回到最新」/ 未跟随新报文计数。
 * 筛选条件变化时回到最新并重置未读基线；基线 id 取离开底部时最后一条可见报文。
 */
export function useFollowLatest(visible: MessageDto[]): FollowLatest {
  const connectionFilter = useApp((s) => s.connectionFilter);
  const topicFilter = useApp((s) => s.topicFilter);
  const categoryMode = useApp((s) => s.categoryMode);
  const categoryIds = useApp((s) => s.categoryIds);
  const keyword = useApp((s) => s.keyword);

  const [follow, setFollow] = useState(true);
  const [unseenBaseline, setUnseenBaseline] = useState(0);

  const filterSignature = useMemo(
    () =>
      [
        connectionFilter ?? "all",
        topicFilter ? topicFilterKey(topicFilter) : "all",
        categoryMode,
        categoryIds.join(","),
        keyword.trim().toLowerCase(),
      ].join("|"),
    [connectionFilter, topicFilter, categoryMode, categoryIds, keyword],
  );

  // 筛选条件变化后回到最新并重置未读计数
  useEffect(() => {
    setFollow(true);
    setUnseenBaseline(0);
  }, [filterSignature]);

  const unseenCount = useMemo(
    () => (follow ? 0 : countUnseenMessages(visible, unseenBaseline)),
    [follow, visible, unseenBaseline],
  );

  return {
    follow,
    unseenCount,
    filterSignature,
    onLeaveBottom: (maxId) => {
      setFollow(false);
      setUnseenBaseline(maxId);
    },
    onReachBottom: () => {
      setFollow(true);
      setUnseenBaseline(0);
    },
    onReturnToLatest: () => {
      setFollow(true);
      setUnseenBaseline(0);
    },
  };
}
