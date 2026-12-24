import { useCallback, useEffect, useState } from "react";
import {
  COMPACT_HIDDEN_COLUMNS,
  loadHiddenColumns,
  saveHiddenColumns,
  type OptionalMessageColumnId,
} from "./message-columns";

export type MessageColumnControls = {
  hiddenColumns: readonly OptionalMessageColumnId[];
  toggleColumn: (id: OptionalMessageColumnId) => void;
  showAllColumns: () => void;
  showCompactColumns: () => void;
};

/**
 * 报文列显隐状态：初始值来自 localStorage，每次修改同步写回。
 * 状态放在 MessageArea 内共享给工具栏（菜单）和表格（布局）。
 */
export function useMessageColumns(): MessageColumnControls {
  const [hiddenColumns, setHiddenColumns] =
    useState<OptionalMessageColumnId[]>(loadHiddenColumns);

  useEffect(() => {
    saveHiddenColumns(hiddenColumns);
  }, [hiddenColumns]);

  const toggleColumn = useCallback((id: OptionalMessageColumnId) => {
    setHiddenColumns((previous) =>
      previous.includes(id)
        ? previous.filter((columnId) => columnId !== id)
        : [...previous, id],
    );
  }, []);

  const showAllColumns = useCallback(() => setHiddenColumns([]), []);

  const showCompactColumns = useCallback(
    () => setHiddenColumns([...COMPACT_HIDDEN_COLUMNS]),
    [],
  );

  return { hiddenColumns, toggleColumn, showAllColumns, showCompactColumns };
}
