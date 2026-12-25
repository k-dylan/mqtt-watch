import { useEffect, type CSSProperties } from "react";
import { Toaster } from "sonner";
import { AppBar } from "@/components/AppBar";
import { AppDialogs } from "@/components/AppDialogs";
import { BootScreen } from "@/components/BootScreen";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorkspaceLayout } from "@/components/WorkspaceLayout";
import { useResolvedTheme } from "@/hooks/useTheme";
import { useTypography } from "@/hooks/useTypography";
import { installNativeContextMenuGuard } from "@/lib/native-context-menu";
import { useApp } from "@/lib/store";
import { refreshSystemLocale, useLocale } from "@/lib/i18n";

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
  const theme = useResolvedTheme();
  const locale = useLocale();
  useTypography();

  useEffect(() => {
    void useApp.getState().initApp();
  }, []);

  useEffect(() => installNativeContextMenuGuard(), []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    const onChange = () => refreshSystemLocale();
    window.addEventListener("languagechange", onChange);
    return () => window.removeEventListener("languagechange", onChange);
  }, []);

  return (
    <TooltipProvider delayDuration={350} skipDelayDuration={150}>
      <div className="h-screen w-screen overflow-hidden bg-background text-foreground">
        <div className="flex h-full min-w-[1120px] flex-col">
          {phase === "loading" ? (
            <BootScreen state="loading" />
          ) : phase === "error" ? (
            <BootScreen state="error" />
          ) : (
            <>
              <AppBar />
              <WorkspaceLayout />
              <AppDialogs />
            </>
          )}

          <ConfirmDialog />

          <Toaster
            theme={theme}
            position="top-center"
            offset={16}
            gap={8}
            duration={3600}
            style={TOAST_STYLE}
            toastOptions={{
              classNames: {
                toast:
                  "font-sans !text-12 !rounded-[10px] !shadow-[0_16px_40px_-12px_rgba(8,22,18,0.35)]",
                title: "!text-12 !font-medium",
                description: "!text-11 !text-muted-foreground",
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
