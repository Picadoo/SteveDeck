export type ViewerChatChannel = "chat" | "actionbar" | "error";
export type ViewerChatSize = "xs" | "sm" | "md";
export type ViewerOverlayPresetId = "clean" | "compact" | "full";

export interface ViewerOverlayConfig {
  chatEnabled: boolean;
  chatMaxLines: number;
  chatDurationSec: number;
  chatMaxWidthPct: number;
  chatSize: ViewerChatSize;
  chatChannels: {
    chat: boolean;
    actionbar: boolean;
    error: boolean;
  };
  showHud: boolean;
  showTargetBar: boolean;
}

export interface FloatOverlayLine {
  seq: number;
  text: string;
  level: ViewerChatChannel;
  bornAt: number;
}

export const VIEWER_OVERLAY_CFG_KEY = "mcbot.viewer.overlayCfg.v1";

export const VIEWER_OVERLAY_PRESETS: Record<ViewerOverlayPresetId, ViewerOverlayConfig> = {
  clean: {
    chatEnabled: false,
    chatMaxLines: 2,
    chatDurationSec: 4,
    chatMaxWidthPct: 60,
    chatSize: "xs",
    chatChannels: { chat: true, actionbar: false, error: true },
    showHud: false,
    showTargetBar: true,
  },
  compact: {
    chatEnabled: true,
    chatMaxLines: 2,
    chatDurationSec: 4,
    chatMaxWidthPct: 60,
    chatSize: "xs",
    chatChannels: { chat: true, actionbar: false, error: true },
    showHud: true,
    showTargetBar: true,
  },
  full: {
    chatEnabled: true,
    chatMaxLines: 5,
    chatDurationSec: 7,
    chatMaxWidthPct: 80,
    chatSize: "sm",
    chatChannels: { chat: true, actionbar: true, error: true },
    showHud: true,
    showTargetBar: true,
  },
};

export const DEFAULT_VIEWER_OVERLAY_CONFIG: ViewerOverlayConfig = VIEWER_OVERLAY_PRESETS.compact;

function cloneConfig(cfg: ViewerOverlayConfig): ViewerOverlayConfig {
  return {
    ...cfg,
    chatChannels: { ...cfg.chatChannels },
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeViewerOverlayConfig(raw: unknown): ViewerOverlayConfig {
  const def = DEFAULT_VIEWER_OVERLAY_CONFIG;
  if (!isPlainObject(raw)) return cloneConfig(def);

  const chRaw = isPlainObject(raw.chatChannels) ? raw.chatChannels : null;
  const chatSize: ViewerChatSize =
    raw.chatSize === "xs" || raw.chatSize === "sm" || raw.chatSize === "md" ? raw.chatSize : def.chatSize;

  return {
    chatEnabled: typeof raw.chatEnabled === "boolean" ? raw.chatEnabled : def.chatEnabled,
    chatMaxLines: clampInt(raw.chatMaxLines, 1, 6, def.chatMaxLines),
    chatDurationSec: clampInt(raw.chatDurationSec, 2, 12, def.chatDurationSec),
    chatMaxWidthPct: clampInt(raw.chatMaxWidthPct, 40, 90, def.chatMaxWidthPct),
    chatSize,
    chatChannels: {
      chat: typeof chRaw?.chat === "boolean" ? chRaw.chat : def.chatChannels.chat,
      actionbar: typeof chRaw?.actionbar === "boolean" ? chRaw.actionbar : def.chatChannels.actionbar,
      error: typeof chRaw?.error === "boolean" ? chRaw.error : def.chatChannels.error,
    },
    showHud: typeof raw.showHud === "boolean" ? raw.showHud : def.showHud,
    showTargetBar: typeof raw.showTargetBar === "boolean" ? raw.showTargetBar : def.showTargetBar,
  };
}

export function loadViewerOverlayConfig(): ViewerOverlayConfig {
  try {
    const raw = localStorage.getItem(VIEWER_OVERLAY_CFG_KEY);
    if (!raw) return cloneConfig(DEFAULT_VIEWER_OVERLAY_CONFIG);
    return sanitizeViewerOverlayConfig(JSON.parse(raw));
  } catch {
    return cloneConfig(DEFAULT_VIEWER_OVERLAY_CONFIG);
  }
}

export function saveViewerOverlayConfig(cfg: ViewerOverlayConfig): void {
  try {
    localStorage.setItem(VIEWER_OVERLAY_CFG_KEY, JSON.stringify(sanitizeViewerOverlayConfig(cfg)));
  } catch {
    /* ignore */
  }
}

function configsEqual(a: ViewerOverlayConfig, b: ViewerOverlayConfig): boolean {
  return (
    a.chatEnabled === b.chatEnabled &&
    a.chatMaxLines === b.chatMaxLines &&
    a.chatDurationSec === b.chatDurationSec &&
    a.chatMaxWidthPct === b.chatMaxWidthPct &&
    a.chatSize === b.chatSize &&
    a.chatChannels.chat === b.chatChannels.chat &&
    a.chatChannels.actionbar === b.chatChannels.actionbar &&
    a.chatChannels.error === b.chatChannels.error &&
    a.showHud === b.showHud &&
    a.showTargetBar === b.showTargetBar
  );
}

export function detectViewerOverlayPreset(cfg: ViewerOverlayConfig): ViewerOverlayPresetId | null {
  if (!cfg.chatEnabled && !cfg.showHud && cfg.showTargetBar === VIEWER_OVERLAY_PRESETS.clean.showTargetBar) {
    return "clean";
  }
  if (configsEqual(cfg, VIEWER_OVERLAY_PRESETS.compact)) return "compact";
  if (configsEqual(cfg, VIEWER_OVERLAY_PRESETS.full)) return "full";
  return null;
}

export function appendOverlayLines(
  prev: FloatOverlayLine[],
  incoming: FloatOverlayLine[],
  maxLines: number,
): FloatOverlayLine[] {
  const rawMax = Number.isFinite(maxLines) ? Math.floor(maxLines) : 6;
  const limit = Math.max(1, Math.min(12, rawMax));
  let next = [...prev];
  for (const item of incoming) {
    // 动作栏常按 tick 刷新（RPG 倒计时/状态栏），只保留最新 1 条，避免把悬浮框撑满
    if (item.level === "actionbar") {
      next = next.filter((l) => l.level !== "actionbar");
    }
    next.push(item);
  }
  return next.slice(-limit);
}

export function pruneExpiredOverlayLines(
  lines: FloatOverlayLine[],
  now: number,
  showMs: number,
): FloatOverlayLine[] {
  const kept = lines.filter((l) => now - l.bornAt < showMs);
  return kept.length === lines.length ? lines : kept;
}

export function filterOverlayLinesByChannels(
  lines: FloatOverlayLine[],
  channels: { chat: boolean; actionbar: boolean; error: boolean },
): FloatOverlayLine[] {
  const kept = lines.filter((l) => channels[l.level]);
  return kept.length === lines.length ? lines : kept;
}
