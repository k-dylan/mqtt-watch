import { useMemo } from "react";
import { useApp } from "@/lib/store";
import {
  groupConnectionsByRuntime,
  type ConnectionGroups,
} from "@/lib/format";
import type {
  ConnectionRecord,
  ConnectionRuntime,
  SubscriptionErrorEvent,
} from "@/lib/types";

export type MessageScope = {
  connections: ConnectionRecord[];
  runtimes: Record<string, ConnectionRuntime>;
  connectionFilter: string | null;
  /** 当前筛选选中的单个服务；全部服务时为 null。 */
  activeConnection: ConnectionRecord | null;
  scopeConnections: ConnectionRecord[];
  /** 当前范围（单个服务或全部服务）按运行时状态的分组。 */
  groups: ConnectionGroups<ConnectionRecord>;
  /** 全部服务中已连接的数量（用于「x / y 已连接」）。 */
  connectedCount: number;
  /** 当前范围内带错误且未连接的服务（重连中 / 连接失败）——用于告警条。 */
  errored: ConnectionRecord[];
  /** 当前范围内的订阅错误（按服务展开）。 */
  subErrors: { conn: ConnectionRecord; err: SubscriptionErrorEvent }[];
};

/** 报文区共享的范围派生：当前服务 / 全部服务 + 各运行时状态分组 + 告警来源。 */
export function useMessageScope(): MessageScope {
  const connections = useApp((s) => s.connections);
  const runtimes = useApp((s) => s.runtimes);
  const connectionFilter = useApp((s) => s.connectionFilter);
  const subscriptionErrors = useApp((s) => s.subscriptionErrors);

  return useMemo(() => {
    const activeConnection =
      connectionFilter === null
        ? null
        : connections.find((c) => c.id === connectionFilter) ?? null;
    const scopeConnections = activeConnection ? [activeConnection] : connections;
    const groups = groupConnectionsByRuntime(scopeConnections, runtimes);
    const allGroups = groupConnectionsByRuntime(connections, runtimes);
    const errored = scopeConnections.filter((c) => {
      const rt = runtimes[c.id];
      return Boolean(rt?.error) && rt.status !== "connected";
    });
    const subErrors = scopeConnections.flatMap((conn) =>
      (subscriptionErrors[conn.id] ?? []).map((err) => ({ conn, err })),
    );
    return {
      connections,
      runtimes,
      connectionFilter,
      activeConnection,
      scopeConnections,
      groups,
      connectedCount: allGroups.connected.length,
      errored,
      subErrors,
    };
  }, [connections, runtimes, connectionFilter, subscriptionErrors]);
}
