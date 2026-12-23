import { useEffect, type CSSProperties } from "react";
import { Toaster } from "sonner";
import { AppBar } from "@/components/AppBar";
import { AppDialogs } from "@/components/AppDialogs";
import { BootScreen } from "@/components/BootScreen";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useResolvedTheme } from "@/hooks/useTheme";
import { useApp } from "@/lib/store";
import { ConnectionsSidebar } from "@/features/connections/ConnectionsSidebar";
import { TopicSidebar } from "@/features/topics/TopicSidebar";
import { MessageArea } from "@/features/messages/MessageArea";

const TOAST_STYLE = {
  "--normal-bg": "var(--surface)",
  "--normal-text": "var(--foreground)",
  "--normal-border": "var(--border-strong)",
  "--success-bg": "var(--surface)",
  "--success-text": "var(--foreground)",
  "--success-border": "var(--primary-border)",
  "--error-bg": "var(--surface)",
  "--error-text": "var(--foreground)",
  "--error-border": "var(--destructive-border)",
  "--border-radius": "10px",
} as CSSProperties;

export default function App() {
  const phase = useApp((s) => s.phase);
  const detailOpen = useApp((s) => s.detailOpen);
  const theme = useResolvedTheme();

  useEffect(() => {
    void useApp.getState().initApp();
  }, []);

  return (
    <TooltipProvider delayDuration={350} skipDelayDuration={150}>
      <div className="h-screen w-screen overflow-auto bg-background text-foreground">
        <div className="flex h-full min-h-[720px] min-w-[1120px] flex-col">
          {phase === "loading" ? (
            <BootScreen state="loading" />
          ) : phase === "error" ? (
            <BootScreen state="error" />
          ) : (
            <>
              <AppBar />
              <main className="flex min-h-0 flex-1">
                <ConnectionsSidebar />
                <TopicSidebar />
                <MessageArea />
              </main>
              <AppDialogs />
            </>
          )}

          <ConfirmDialog />

          <Toaster
            theme={theme}
            position={detailOpen ? "bottom-center" : "bottom-right"}
            offset={16}
            gap={8}
            duration={3600}
            style={TOAST_STYLE}
            toastOptions={{
              classNames: {
                toast:
                  "font-sans !text-[12px] !rounded-[10px] !shadow-[0_16px_40px_-12px_rgba(8,22,18,0.35)]",
                title: "!text-[12px] !font-medium",
                description: "!text-[11px] !text-muted-foreground",
                actionButton: "!bg-primary !text-primary-foreground",
                cancelButton: "!bg-surface-3 !text-foreground",
              },
            }}
          />
        </div>
      </div>
    </TooltipProvider>
  );
}
