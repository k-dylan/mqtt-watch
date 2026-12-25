/** Remember whether the bottom publish panel was expanded (local UI preference). */
export const SEND_PANEL_OPEN_STORAGE_KEY = "mqtt-watch.send-panel-open";

export function loadSendPanelOpen(): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return JSON.parse(localStorage.getItem(SEND_PANEL_OPEN_STORAGE_KEY) ?? "false") === true;
  } catch {
    return false;
  }
}

export function saveSendPanelOpen(open: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SEND_PANEL_OPEN_STORAGE_KEY, JSON.stringify(open));
  } catch {
    // Storage may be full or blocked; the panel still works for this session.
  }
}

/** Resizable bottom publish panel: remember its height independently of open state. */
export const SEND_PANEL_HEIGHT_STORAGE_KEY = "mqtt-watch.send-panel-height";
export const DEFAULT_SEND_PANEL_HEIGHT = 260;
export const MIN_SEND_PANEL_HEIGHT = 200;
export const MAX_SEND_PANEL_HEIGHT = 560;
/** At least this much of the message list stays visible while the panel is open. */
export const MIN_MESSAGE_LIST_HEIGHT = 140;

/** Clamp a desired panel height to the absolute range and the current space budget. */
export function clampSendPanelHeight(
  height: number,
  maxHeight: number = MAX_SEND_PANEL_HEIGHT,
): number {
  if (!Number.isFinite(height)) return DEFAULT_SEND_PANEL_HEIGHT;
  const ceiling = Math.min(
    MAX_SEND_PANEL_HEIGHT,
    Math.max(
      MIN_SEND_PANEL_HEIGHT,
      Math.floor(Number.isFinite(maxHeight) ? maxHeight : MAX_SEND_PANEL_HEIGHT),
    ),
  );
  return Math.round(Math.min(ceiling, Math.max(MIN_SEND_PANEL_HEIGHT, height)));
}

export function loadSendPanelHeight(): number {
  if (typeof localStorage === "undefined") return DEFAULT_SEND_PANEL_HEIGHT;
  try {
    const raw = localStorage.getItem(SEND_PANEL_HEIGHT_STORAGE_KEY);
    if (raw === null) return DEFAULT_SEND_PANEL_HEIGHT;
    const value = Number(raw);
    return Number.isFinite(value) ? clampSendPanelHeight(value) : DEFAULT_SEND_PANEL_HEIGHT;
  } catch {
    return DEFAULT_SEND_PANEL_HEIGHT;
  }
}

export function saveSendPanelHeight(height: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SEND_PANEL_HEIGHT_STORAGE_KEY, String(clampSendPanelHeight(height)));
  } catch {
    // Storage may be full or blocked; the panel still works for this session.
  }
}
