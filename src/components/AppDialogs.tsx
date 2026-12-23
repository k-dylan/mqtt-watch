import { useApp } from "@/lib/store";
import { ConnectionFormDialog } from "@/features/connections/ConnectionFormDialog";
import { CategoryManagerDialog } from "@/features/categories/CategoryManagerDialog";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { ExportDialog } from "@/features/messages/ExportDialog";

/** 弹窗唯一出口：当前只允许一个主弹窗（确认弹窗独立于其上方）。 */
export function AppDialogs() {
  const dialog = useApp((s) => s.dialog);
  if (!dialog) return null;

  switch (dialog.kind) {
    case "connection":
      return (
        <ConnectionFormDialog
          key={dialog.connectionId ?? "new"}
          connectionId={dialog.connectionId}
        />
      );
    case "categories":
      return (
        <CategoryManagerDialog
          key={dialog.createNew ? "new" : "list"}
          createNew={dialog.createNew}
        />
      );
    case "settings":
      return <SettingsDialog />;
    case "export":
      return <ExportDialog />;
    default:
      return null;
  }
}
