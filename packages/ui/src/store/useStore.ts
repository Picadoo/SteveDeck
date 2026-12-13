import { create } from "zustand";
import type {
  BotStatus,
  BotSummary,
  LogLine,
  InventoryItem,
  WindowState,
  MonitorStat,
  ScriptTraceEntry,
} from "@mcbot/protocol";
import { MAX_LITE_LOG_LINES, MAX_LOG_LINES, mergeLogHistory, pushLogLine, pushLogLines } from "@/lib/logBuffer";

export type ConnStatus = "disconnected" | "connecting" | "online" | "error";
export type ClientWindow = WindowState & { openSerial: number };
let nextWindowSerial = 0;

export interface ConnState {
  status: ConnStatus;
  url: string;
  token: string;
  error?: string;
  engine?: { version: string; protocolVersion: number };
  /** 本机内嵌挂机模式（安卓本地 / 桌面内置引擎），区分于 Docker/远程连接 */
  localEmbedded?: boolean;
}

export type ToastTone = "error" | "success" | "info";
export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
  /** 相同文案合并计数（≥2 时显示 ×N） */
  count?: number;
}
let toastSeq = 0;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
const MAX_TOASTS = 5;

/** 脚本运行时反馈（来自引擎 script_status/progress/error/vars），按机器人 id 键 */
export interface ScriptRuntime {
  name?: string;
  status?: string; // running / stopped / rejected
  detail?: string;
  path?: string;
  action?: string;
  loopIter?: number;
  error?: { path?: string; action?: string; message: string; time: string } | null;
  vars?: Record<string, unknown>;
  trace?: ScriptTraceEntry[];
}

interface AppState {
  theme: "light" | "dark";
  /** 背包显示模式：lite 精简（纯文本）/ full 完全（贴图+彩色名+描述） */
  invMode: "lite" | "full";
  /** 可点击聊天：开=渲染 clickEvent/hoverEvent 为可点按钮+悬浮；关=当普通文本（防误点跑指令） */
  clickableChat: boolean;
  /** 切出交互标签页时自动关闭 3D 视角（默认关=暂停流并保持热挂载，切回秒开） */
  viewerCloseOnTabSwitch: boolean;
  conn: ConnState;
  bots: BotSummary[];
  logs: Record<string, LogLine[]>;
  selectedId: string | null;
  /** 模块配置缓存，键为 `${botId}:${module}`，跨开关保留用户填写的参数 */
  moduleConfigs: Record<string, Record<string, unknown>>;
  /** 背包数据，按机器人用户名键 */
  inventory: Record<string, InventoryItem[]>;
  /** 当前打开的窗口/GUI，按机器人用户名键（null 表示无） */
  windows: Record<string, ClientWindow | null>;
  /** 脚本运行时反馈，按机器人 id 键 */
  scriptRuntime: Record<string, ScriptRuntime>;
  /** 消息监听统计，按机器人 id 键 → ruleId → 统计 */
  monitorStats: Record<string, Record<string, MonitorStat>>;
  /** 最近发送的聊天/命令（全局，持久化，去重） */
  chatHistory: string[];
  toasts: Toast[];

  setTheme: (t: "light" | "dark") => void;
  setInvMode: (m: "lite" | "full") => void;
  setClickableChat: (v: boolean) => void;
  setViewerCloseOnTabSwitch: (v: boolean) => void;
  setModuleConfig: (botId: string, module: string, config: Record<string, unknown>) => void;
  setInventory: (user: string, items: InventoryItem[]) => void;
  setWindow: (user: string, win: WindowState | null, source?: "open" | "update") => void;
  mergeScriptRuntime: (id: string, patch: Partial<ScriptRuntime>) => void;
  appendScriptTrace: (id: string, entry: ScriptTraceEntry) => void;
  setMonitorStats: (id: string, stats: Record<string, MonitorStat>) => void;
  pushCmd: (c: string) => void;
  pushToast: (message: string, tone?: ToastTone) => void;
  dismissToast: (id: number) => void;
  pauseToast: (id: number) => void;
  resumeToast: (id: number) => void;
  toggleTheme: () => void;
  setConn: (partial: Partial<ConnState>) => void;
  setBots: (bots: BotSummary[]) => void;
  upsertBot: (bot: BotStatus) => void;
  removeBot: (id: string) => void;
  /** 清空所有 per-bot 映射与选中项（切换引擎/断开时调用，防陈旧数据串引擎） */
  resetSession: () => void;
  appendLog: (id: string, line: LogLine) => void;
  appendLogsBatch: (entries: Array<{ id: string; line: LogLine }>) => void;
  mergeLogsHistory: (history: Record<string, LogLine[]>) => void;
  clearLog: (id: string) => void;
  setSelected: (id: string | null) => void;
}

function applyTheme(theme: "light" | "dark") {
  const root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  try {
    localStorage.setItem("mcbot.theme", theme);
  } catch {
    /* ignore */
  }
}

function initialTheme(): "light" | "dark" {
  try {
    const saved = localStorage.getItem("mcbot.theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* ignore */
  }
  return "dark";
}

function initialInvMode(): "lite" | "full" {
  try {
    const saved = localStorage.getItem("mcbot.invmode");
    if (saved === "lite" || saved === "full") return saved;
  } catch {
    /* ignore */
  }
  return "full";
}

function initialClickableChat(): boolean {
  try {
    return localStorage.getItem("mcbot.clickchat") !== "0"; // 默认开启
  } catch {
    return true;
  }
}

function initialViewerCloseOnTabSwitch(): boolean {
  try {
    return localStorage.getItem("mcbot.viewer.closeOnTabSwitch") === "1"; // 默认不关闭，只暂停省资源
  } catch {
    return false;
  }
}

const CMD_KEY = "mcbot.cmdhistory";
function loadCmdHistory(): string[] {
  try {
    const raw = localStorage.getItem(CMD_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* ignore */
  }
  return [];
}

export const useStore = create<AppState>((set, get) => ({
  theme: initialTheme(),
  invMode: initialInvMode(),
  clickableChat: initialClickableChat(),
  viewerCloseOnTabSwitch: initialViewerCloseOnTabSwitch(),
  conn: { status: "disconnected", url: "", token: "" },
  bots: [],
  logs: {},
  selectedId: null,
  moduleConfigs: {},
  inventory: {},
  windows: {},
  scriptRuntime: {},
  monitorStats: {},
  chatHistory: loadCmdHistory(),
  toasts: [],

  pushToast: (message, tone = "info") => {
    // 相同文案+类型 → 合并为 ×N 并重置消失计时（连点失败不再静默吞掉，也不堆叠刷屏）
    const dup = get().toasts.find((t) => t.message === message && t.tone === tone);
    if (dup) {
      set((s) => ({
        toasts: s.toasts.map((t) => (t.id === dup.id ? { ...t, count: (t.count ?? 1) + 1 } : t)),
      }));
      // 计时器不存在 = 用户正悬停暂停阅读 → 只加计数，不打破暂停语义
      const old = toastTimers.get(dup.id);
      if (old) {
        clearTimeout(old);
        toastTimers.set(dup.id, setTimeout(() => get().dismissToast(dup.id), 4000));
      }
      return;
    }
    const id = ++toastSeq;
    set((s) => {
      const toasts = [...s.toasts, { id, message, tone }];
      // 上限 5 条：挤掉最旧的（其计时器一并清理）
      while (toasts.length > MAX_TOASTS) {
        const drop = toasts.shift()!;
        const t = toastTimers.get(drop.id);
        if (t) clearTimeout(t);
        toastTimers.delete(drop.id);
      }
      return { toasts };
    });
    const timer = setTimeout(() => get().dismissToast(id), 4000);
    toastTimers.set(id, timer);
  },
  dismissToast: (id) => {
    const timer = toastTimers.get(id);
    if (timer) { clearTimeout(timer); toastTimers.delete(id); }
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
  pauseToast: (id) => {
    const timer = toastTimers.get(id);
    if (timer) { clearTimeout(timer); toastTimers.delete(id); }
  },
  resumeToast: (id) => {
    if (!get().toasts.some((t) => t.id === id)) return;
    const old = toastTimers.get(id);
    if (old) clearTimeout(old); // 防孤儿计时器（合并分支可能已重设过）
    const timer = setTimeout(() => get().dismissToast(id), 2000);
    toastTimers.set(id, timer);
  },

  setModuleConfig: (botId, module, config) =>
    set((s) => ({
      moduleConfigs: { ...s.moduleConfigs, [`${botId}:${module}`]: config },
    })),
  setInventory: (user, items) =>
    set((s) => ({ inventory: { ...s.inventory, [user]: items } })),
  setWindow: (user, win, source) => set((state) => {
    const previous = state.windows[user];
    if (source === "update" && (!previous || previous.id !== win?.id)) return state;
    const current = win && {
      ...win,
      ...(source === "update" && previous && {
        automated: previous.automated,
        automatedBy: previous.automatedBy,
      }),
      openSerial: source !== "open" && previous?.id === win.id ? previous.openSerial : ++nextWindowSerial,
    };
    return { windows: { ...state.windows, [user]: current } };
  }),
  mergeScriptRuntime: (id, patch) =>
    set((s) => ({ scriptRuntime: { ...s.scriptRuntime, [id]: { ...s.scriptRuntime[id], ...patch } } })),
  appendScriptTrace: (id, entry) =>
    set((s) => {
      const prev = s.scriptRuntime[id] || {};
      const list = Array.isArray(prev.trace) ? prev.trace.slice() : [];
      const last = list[list.length - 1];
      if (
        entry.status === "error" &&
        last &&
        last.path === entry.path &&
        last.action === entry.action &&
        last.status === "ok"
      ) {
        list[list.length - 1] = { ...last, status: "error", detail: entry.detail ?? last.detail };
      } else {
        list.push(entry);
        if (list.length > 40) list.shift();
      }
      return {
        scriptRuntime: {
          ...s.scriptRuntime,
          [id]: { ...prev, trace: list },
        },
      };
    }),
  setMonitorStats: (id, stats) =>
    set((s) => ({ monitorStats: { ...s.monitorStats, [id]: stats } })),
  pushCmd: (c) =>
    set((s) => {
      const cmd = c.trim();
      if (!cmd) return {};
      const next = [cmd, ...s.chatHistory.filter((x) => x !== cmd)].slice(0, 30);
      try {
        localStorage.setItem(CMD_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return { chatHistory: next };
    }),
  setTheme: (t) => {
    applyTheme(t);
    set({ theme: t });
  },
  setInvMode: (m) => {
    try {
      localStorage.setItem("mcbot.invmode", m);
    } catch {
      /* ignore */
    }
    set({ invMode: m });
  },
  setClickableChat: (v) => {
    try {
      localStorage.setItem("mcbot.clickchat", v ? "1" : "0");
    } catch {
      /* ignore */
    }
    set({ clickableChat: v });
  },
  setViewerCloseOnTabSwitch: (v) => {
    try {
      localStorage.setItem("mcbot.viewer.closeOnTabSwitch", v ? "1" : "0");
    } catch {
      /* ignore */
    }
    set({ viewerCloseOnTabSwitch: v });
  },
  toggleTheme: () => {
    const next = get().theme === "dark" ? "light" : "dark";
    applyTheme(next);
    set({ theme: next });
  },
  setConn: (partial) => set((s) => ({ conn: { ...s.conn, ...partial } })),
  setBots: (bots) =>
    set((s) => {
      const ids = new Set(bots.map((b) => b.id));
      let selectedId = s.selectedId;
      if (!selectedId && bots.length) selectedId = bots[0].id;
      if (selectedId && !ids.has(selectedId)) selectedId = bots[0]?.id ?? null;
      let windows = s.windows;
      let winChanged = false;
      for (const b of bots) {
        if (!b.online && (windows[b.id] || (b.username && windows[b.username]))) {
          if (!winChanged) {
            windows = { ...windows };
            winChanged = true;
          }
          delete windows[b.id];
          if (b.username) delete windows[b.username];
        }
      }
      return winChanged ? { bots, selectedId, windows } : { bots, selectedId };
    }),
  upsertBot: (bot) =>
    set((s) => {
      const idx = s.bots.findIndex((b) => b.id === bot.id);
      let windows = s.windows;
      let winChanged = false;
      if (!bot.online && (windows[bot.id] || (bot.username && windows[bot.username]))) {
        windows = { ...windows };
        delete windows[bot.id];
        if (bot.username) delete windows[bot.username];
        winChanged = true;
      }
      if (idx === -1) {
        return winChanged ? { bots: [...s.bots, bot], windows } : { bots: [...s.bots, bot] };
      }
      // 注：不做「无变化短路」——BOT_STATUS 的 uptime 每帧必变，短路永远打不中（复查证实是死优化）。
      // 重渲收敛靠 BotRow/QuickCommands 的 memo + 未变化 bot 保留旧引用（slice 只换目标项）。
      const next = s.bots.slice();
      next[idx] = { ...next[idx], ...bot };
      return winChanged ? { bots: next, windows } : { bots: next };
    }),
  removeBot: (id) =>
    set((s) => {
      const removed = s.bots.find((b) => b.id === id);
      const bots = s.bots.filter((b) => b.id !== id);
      // UICORE-1：回收该 bot 的全部 per-bot 映射，避免删/重建累积永不可达的陈旧条目
      const logs = { ...s.logs };
      delete logs[id];
      const scriptRuntime = { ...s.scriptRuntime };
      delete scriptRuntime[id];
      const monitorStats = { ...s.monitorStats };
      delete monitorStats[id];
      // inventory/windows 键为 _bid||username（见 engine.ts），两种键形都清
      const inventory = { ...s.inventory };
      const windows = { ...s.windows };
      delete inventory[id];
      delete windows[id];
      if (removed?.username) {
        delete inventory[removed.username];
        delete windows[removed.username];
      }
      // moduleConfigs 键为 `${id}:${module}`，删该 id 的所有模块项
      const moduleConfigs = { ...s.moduleConfigs };
      for (const k of Object.keys(moduleConfigs)) {
        if (k.startsWith(`${id}:`)) delete moduleConfigs[k];
      }
      const selectedId = s.selectedId === id ? (bots[0]?.id ?? null) : s.selectedId;
      return { bots, logs, scriptRuntime, monitorStats, inventory, windows, moduleConfigs, selectedId };
    }),
  resetSession: () =>
    set({
      bots: [],
      logs: {},
      inventory: {},
      windows: {},
      scriptRuntime: {},
      monitorStats: {},
      moduleConfigs: {},
      selectedId: null,
    }),
  // seq 赋值/plain 缓存/滑动窗口在 lib/logBuffer.ts（纯逻辑，有单测）；lite 假人用更小上限防多开撑爆内存
  appendLog: (id, line) =>
    set((s) => {
      const isLite = s.bots.some((b) => b.id === id && b.lite);
      const cap = isLite ? MAX_LITE_LOG_LINES : MAX_LOG_LINES;
      return { logs: { ...s.logs, [id]: pushLogLine(s.logs[id] ?? [], line, cap) } };
    }),
  appendLogsBatch: (entries) => {
    if (entries.length === 0) return;
    set((s) => {
      const grouped = new Map<string, LogLine[]>();
      for (const { id, line } of entries) {
        let bucket = grouped.get(id);
        if (!bucket) {
          bucket = [];
          grouped.set(id, bucket);
        }
        bucket.push(line);
      }
      const nextLogs = { ...s.logs };
      for (const [id, lines] of grouped) {
        const isLite = s.bots.some((b) => b.id === id && b.lite);
        const cap = isLite ? MAX_LITE_LOG_LINES : MAX_LOG_LINES;
        nextLogs[id] = pushLogLines(nextLogs[id] ?? [], lines, cap);
      }
      return { logs: nextLogs };
    });
  },
  mergeLogsHistory: (history) => {
    const entries = Object.entries(history || {});
    if (entries.length === 0) return;
    set((s) => {
      let changed = false;
      const nextLogs = { ...s.logs };
      for (const [id, lines] of entries) {
        if (!Array.isArray(lines) || lines.length === 0) continue;
        const isLite = s.bots.some((b) => b.id === id && b.lite);
        const cap = isLite ? MAX_LITE_LOG_LINES : MAX_LOG_LINES;
        const prev = nextLogs[id] ?? [];
        const merged = mergeLogHistory(prev, lines, cap);
        if (merged !== prev) {
          nextLogs[id] = merged;
          changed = true;
        }
      }
      return changed ? { logs: nextLogs } : {};
    });
  },
  clearLog: (id) => set((s) => ({ logs: { ...s.logs, [id]: [] } })),
  setSelected: (id) => set({ selectedId: id }),
}));
