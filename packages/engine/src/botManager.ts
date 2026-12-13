import { randomUUID } from "crypto";
import type { Server as IOServer } from "socket.io";
import {
  type BotConfig,
  type BotConfigInput,
  type BotSessionEndReason,
  type BotSessionHistory,
  type BotSummary,
  type DataBundle,
  type LogLine,
  type SavedLocationSummary,
  ServerEvents,
} from "@mcbot/protocol";
import {
  loadBots,
  saveBots,
  loadScripts as loadScriptsFile,
  saveScripts as saveScriptsFile,
  loadCustomScripts as loadCustomScriptsFile,
  saveCustomScripts as saveCustomScriptsFile,
  loadDailyOnline,
  saveDailyOnline,
  loadBotLogs,
  saveBotLogs,
  loadSessionLogs,
  saveSessionLogs,
  queueBotLogs,
  queueSessionLogs,
  queueDailyOnline,
  drainSnapshots,
  type PersistedBotLogs,
} from "./storage";
import { DailyOnlineTracker } from "./utils/dailyOnline";
import { SessionLogTracker } from "./utils/sessionLog";
import { maxHealthOf } from "./utils/botStats";
import { cancelAutomaticReconnect } from "./instance/reconnectQueue";

import type { BotInstance, BotInstanceCtor } from "./types/botInstance";

// 复用的核心逻辑（CommonJS JS 模块）。类型契约见 types/botInstance.ts——
// 方法/字段名强校验（拼错编译期报错），签名从宽（逐步收紧）。
const BotInstanceClass = require("./BotInstance") as BotInstanceCtor;
const logger = require("./utils/logger");
const { getServerAdapter } = require("./adapters");
const { validateAuthCommandTemplate } = require("./utils/chatSafety");
const {
  getAllRulePacks,
  hasRulePacks,
  getRulePackRev,
  reloadRulePacks: reloadRulePackStore,
  resolveRulePacksForBot,
  saveRulePack: saveRulePackStore,
} = require("./rulePacks/store");

// 透传事件白名单 = UI（packages/ui/src/lib/engine.ts）实际监听的模块专属事件。
// 引擎新增推送事件时必须同步：UI 加监听 + 此处加名单；只加引擎侧=死推送（历史上积累过 5 个）。
const PASSTHROUGH_EVENTS = new Set([
  "player_inv_data",
  "window_open",
  "window_close",
  "window_update",
  "script_status",
  "script_progress",
  "script_error",
  "script_vars",
  "monitor_stats",
]);
const warnedPassthrough = new Set<string>();

// API-6：bot 配置输入校验——端口范围、字段类型/长度，挡类型混淆与无界字段入盘/广播。
const MAX_STR = 120;
function validateBotInput(
  input: (Partial<BotConfigInput> & { loginPassword?: string | null; clearLoginPassword?: boolean }) | undefined,
): string | null {
  if (!input) return null;
  if (input.port !== undefined && input.port !== null) {
    const p = Number(input.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return "端口需为 1-65535 的整数";
  }
  const limits: [keyof BotConfigInput, number][] = [
    ["username", MAX_STR],
    ["host", MAX_STR],
    ["version", 24],
    ["loginPassword", MAX_STR],
    ["loginCommand", 200],
    ["note", 500],
  ];
  for (const [k, max] of limits) {
    const v = input[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return `${String(k)} 类型无效`;
    if (v.length > max) return `${String(k)} 过长(>${max})`;
  }
  if (typeof input.loginCommand === "string" && input.loginCommand.trim()) {
    const check = validateAuthCommandTemplate(input.loginCommand);
    if (!check.ok) return check.error || "登录指令格式无效";
  }
  const regCmd = (input.settings as any)?.registerCommand;
  if (typeof regCmd === "string" && regCmd.trim()) {
    const check = validateAuthCommandTemplate(regCmd);
    if (!check.ok) return check.error || "注册指令格式无效";
  }
  return null;
}

/** 逐项清洗地点配置（挡 null / 非有限坐标 / 畸形步骤破坏所有快照与初始化）。 */
export function sanitizeSavedLocations(v: unknown): any[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: any[] = [];
  for (const item of v) {
    if (out.length >= 200) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const loc = item as Record<string, unknown>;
    const x = Number(loc.x);
    const y = Number(loc.y);
    const z = Number(loc.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const id = typeof loc.id === "string" ? loc.id.trim().slice(0, 80) : "";
    const name = typeof loc.name === "string" ? loc.name.trim().slice(0, 80) : "";
    if (!id || !name) continue;
    const cleaned: Record<string, unknown> = { id, name, x, y, z };
    if (typeof loc.dimension === "string" && loc.dimension.trim()) {
      cleaned.dimension = loc.dimension.trim().slice(0, 40);
    }
    if (typeof loc.command === "string" && loc.command.trim()) {
      cleaned.command = loc.command.trim().slice(0, 256);
    }
    if (Array.isArray(loc.steps)) {
      cleaned.steps = loc.steps
        .filter((s) => s && typeof s === "object" && !Array.isArray(s) && typeof (s as any).do === "string")
        .slice(0, 200);
    }
    if (typeof loc.createdAt === "number" && Number.isFinite(loc.createdAt)) {
      cleaned.createdAt = loc.createdAt;
    }
    out.push(cleaned);
  }
  return out;
}

function summarizeLocations(locations?: any[]): SavedLocationSummary[] {
  if (!Array.isArray(locations) || !locations.length) return [];
  const result = new Array<SavedLocationSummary>(locations.length);
  let count = 0;
  for (const location of locations) {
    if (!location || typeof location !== "object" || !Number.isFinite(Number(location.x)) ||
        !Number.isFinite(Number(location.y)) || !Number.isFinite(Number(location.z))) continue;
    result[count++] = {
      id: location.id,
      name: location.name,
      x: location.x,
      y: location.y,
      z: location.z,
      dimension: location.dimension,
      command: location.command,
      stepCount: Array.isArray(location.steps) ? location.steps.length : 0,
    };
  }
  if (count !== locations.length) result.length = count;
  return result;
}

// API-7：settings 白名单。客户端传入的 settings 不再「整对象浅 spread 原样并入并落盘」，
// 而是只挑出引擎实际读取的已知键 + 做基本类型校验后再合并，避免任意客户端键灌进引擎状态/持久化。
// 键集合 = BotSettings 接口里引擎各处实际消费的字段（含历史遗留 scripts/trash_cleaner）。
// 校验策略：基本类型挡明显类型混淆；复杂结构（数组/对象）只校验「是数组/是对象」，元素形状交由各模块自身防御。
const SETTINGS_SANITIZERS: Record<string, (v: unknown) => unknown | undefined> = {
  autoStart: (v) => (typeof v === "boolean" ? v : undefined),
  // —— 连接 / 重连 ——
  autoReconnect: (v) => (typeof v === "boolean" ? v : undefined),
  reconnectDelay: (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
  maxReconnectAttempts: (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
  // —— Forge / 移动 ——
  forge: (v) => (typeof v === "boolean" ? v : undefined),
  forgeMods: (v) => (Array.isArray(v) ? v : undefined),
  rawMove: (v) => (typeof v === "boolean" ? v : undefined),
  viewDistance: (v) =>
    typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) ? v : undefined,
  // —— 寻路 / 行为 ——
  allowDig: (v) => (typeof v === "boolean" ? v : undefined),
  respawnCommand: (v) => (typeof v === "string" && v.length <= 256 ? v : undefined),
  returnOnDeath: (v) => (typeof v === "boolean" ? v : undefined),
  // —— 假人（氛围组）——
  lite: (v) => (typeof v === "boolean" ? v : undefined),
  antiAfk: (v) => (typeof v === "boolean" ? v : undefined),
  rejoinCommand: (v) => (typeof v === "string" && v.length <= 256 ? v : undefined),
  registerCommand: (v) => {
    if (typeof v !== "string" || v.length > 256) return undefined;
    const c = validateAuthCommandTemplate(v);
    return c.ok ? c.template : undefined;
  },
  registered: (v) => (typeof v === "boolean" ? v : undefined),
  // —— 模块开关 / 配置 ——（对象/数组按引用并入，元素形状由各模块自身防御）
  combat: (v) => (typeof v === "boolean" ? v : undefined),
  combatConfig: (v) => (v && typeof v === "object" ? v : undefined),
  fishing: (v) => (typeof v === "boolean" ? v : undefined),
  fishingMode: (v) => (typeof v === 'string' && /^[a-z0-9_-]{1,64}$/.test(v) ? v : undefined),
  fishingAutoStartPaused: (v) => (typeof v === "boolean" ? v : undefined),
  particleObserve: (v) => (typeof v === "boolean" ? v : undefined),
  autoFarm: (v) => (v && typeof v === "object" ? v : undefined),
  autoMine: (v) => (v && typeof v === "object" ? v : undefined),
  mobHunter: (v) => (v && typeof v === "object" ? v : undefined),
  follow: (v) => (v && typeof v === "object" ? v : undefined),
  trash_cleaner: (v) => (v && typeof v === "object" ? v : undefined),
  autoUse: (v) => (v && typeof v === "object" ? v : undefined),
  autoChat: (v) => (v && typeof v === "object" ? v : undefined),
  playerWatch: (v) => (v && typeof v === "object" ? v : undefined),
  // —— 定时 / 脚本 / 地点 / 监听 ——
  schedules: (v) => (Array.isArray(v) ? v : undefined),
  savedLocations: sanitizeSavedLocations,
  activeScript: (v) => (typeof v === "string" || v === null ? v : undefined),
  monitorRules: (v) => (Array.isArray(v) ? v : undefined),
  rulePackIds: (v) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 64).slice(0, 64) : undefined,
  disabledRulePackIds: (v) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 64).slice(0, 64) : undefined,
  scripts: (v) => (v && typeof v === "object" ? v : undefined), // 历史遗留：旧版脚本库回退源
};

/** 按白名单 + 基本类型校验，从客户端 patch.settings 中挑出合法键，返回可安全合并的子对象。 */
function sanitizeSettingsPatch(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== "object") return out;
  const src = input as Record<string, unknown>;
  for (const key of Object.keys(SETTINGS_SANITIZERS)) {
    if (!(key in src)) continue; // 只合并显式传入的键（未传保留旧值）
    const cleaned = SETTINGS_SANITIZERS[key](src[key]);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

/** 广播链：兼容被复用模块的 io.to(room).to(room).emit() 调用形态。
 *  单主人模型下「所有已认证客户端」即目标，故忽略 room 一律广播。 */
interface EmitChain {
  hasClients(): boolean;
  to(room?: string): EmitChain;
  emit(event: string, payload: unknown): void;
  // 暴露真实 IOServer 的 engine（含 clientsCount）给 BotInstance.hasWatchers()：
  // 无客户端连接时模块可跳过周期性重活（MODB-11 门控）。广播壳本身不持连接，故借真实 io。
  engine?: { clientsCount?: number };
}

const MAX_LOG_HISTORY = 300;
const MAX_LITE_LOG_HISTORY = 120;
const MAX_DISK_LOG_HISTORY = 200;
const MAX_LITE_DISK_LOG_HISTORY = 80;

class BotManager {
  private io!: IOServer;
  private bots = new Map<string, BotInstance>(); // id -> BotInstance
  private configs: BotConfig[] = [];
  private configById = new Map<string, BotConfig>(); // id -> BotConfig（O(1) 热路径查找）
  private recentChat = new Map<string, string[]>(); // id -> 服务器聊天
  private recentOps = new Map<string, string[]>(); // id -> 机器人操作日志
  private logHistory = new Map<string, LogLine[]>(); // id -> 后台持续记录的结构化日志（无论页面是否打开）
  private nextLogEid = 1;
  private botLogsDirty = false;
  private botLogRevision = 0;
  private botLogsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private botLogsSaveDueAt = 0;
  private dailyOnline = new DailyOnlineTracker();
  private dailyOnlineTimer: ReturnType<typeof setInterval> | null = null;
  private lastDailySaveAt = 0;
  private lastSessionHeartbeatSaveAt = 0;
  private sessionLog = new SessionLogTracker();
  private sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDownReason: string | null = null;
  private stopping: Promise<boolean> | null = null;
  private pendingStarts = new Map<string, ReturnType<typeof setTimeout>>();
  private batchingSettings = false;

  private hasClients(): boolean {
    const count = this.io?.sockets?.sockets?.size ?? this.io?.engine?.clientsCount;
    return typeof count === "number" ? count > 0 : true;
  }

  private pushLine(map: Map<string, string[]>, id: string, text?: string): void {
    if (!id || !text) return;
    const arr = map.get(id) ?? [];
    arr.push(text);
    while (arr.length > 40) arr.shift();
    map.set(id, arr);
  }
  getRecentChat(id: string): string[] {
    return this.recentChat.get(id) ?? [];
  }
  getRecentOps(id: string): string[] {
    return this.recentOps.get(id) ?? [];
  }
  private dropLogs(id: string): void {
    this.recentChat.delete(id);
    this.recentOps.delete(id);
  }
  getConfig(id: string): BotConfig | undefined {
    return this.configById.get(id);
  }

  private normalizeLogLevel(payload: any): LogLine["level"] {
    if (payload?.actionbar) return "actionbar";
    if (payload?.chat) return "chat";
    if (payload?.level === "warn" || payload?.level === "error" || payload?.level === "info") {
      return payload.level;
    }
    return "info";
  }

  private scheduleBotLogsSave(delayMs: number): void {
    if (this.shuttingDownReason) return;
    const dueAt = Date.now() + delayMs;
    if (this.botLogsSaveTimer !== null) {
      if (dueAt >= this.botLogsSaveDueAt - 100) return;
      clearTimeout(this.botLogsSaveTimer);
      this.botLogsSaveTimer = null;
    }
    this.botLogsSaveDueAt = dueAt;
    this.botLogsSaveTimer = setTimeout(() => {
      this.botLogsSaveTimer = null;
      this.botLogsSaveDueAt = 0;
      void this.writeBotLogs();
    }, delayMs);
    this.botLogsSaveTimer.unref?.();
  }

  private recordBotLog(cfg: BotConfig, raw: Omit<LogLine, "eid">, important = false): LogLine {
    const entry: LogLine = {
      eid: this.nextLogEid++,
      time: raw.time,
      text: raw.text,
      level: raw.level ?? "info",
    };
    if (raw.kind) entry.kind = raw.kind;
    if (raw.segments && raw.segments.length > 0) entry.segments = raw.segments;
    const cap = cfg.settings?.lite ? MAX_LITE_LOG_HISTORY : MAX_LOG_HISTORY;
    const arr = this.logHistory.get(cfg.id) ?? [];
    arr.push(Object.freeze(entry));
    while (arr.length > cap) arr.shift();
    this.logHistory.set(cfg.id, arr);
    this.botLogsDirty = true;
    this.botLogRevision++;
    this.scheduleBotLogsSave(important ? 1000 : 10_000);
    return entry;
  }

  private botLogSnapshot(): PersistedBotLogs {
    const bots: Record<string, LogLine[]> = Object.create(null);
    for (const [id, arr] of this.logHistory.entries()) {
      if (arr.length === 0) continue;
      const cfg = this.configById.get(id);
      if (!cfg) continue;
      const diskCap = cfg.settings?.lite ? MAX_LITE_DISK_LOG_HISTORY : MAX_DISK_LOG_HISTORY;
      bots[id] = arr.slice(-diskCap);
    }
    return { nextEid: this.nextLogEid, bots };
  }

  private async writeBotLogs(): Promise<boolean> {
    if (!this.botLogsDirty) return true;
    const revision = this.botLogRevision;
    const saved = await queueBotLogs(this.botLogSnapshot());
    if (revision === this.botLogRevision && this.botLogsDirty) {
      if (saved) this.botLogsDirty = false;
      else this.scheduleBotLogsSave(15_000);
    }
    return saved;
  }

  flushBotLogs(): void {
    if (this.botLogsSaveTimer) {
      clearTimeout(this.botLogsSaveTimer);
      this.botLogsSaveTimer = null;
      this.botLogsSaveDueAt = 0;
    }
    if (!this.botLogsDirty) return;
    if (saveBotLogs(this.botLogSnapshot())) {
      this.botLogsDirty = false;
    } else {
      this.scheduleBotLogsSave(15_000);
    }
  }

  getLogHistorySnapshot(): Record<string, LogLine[]> {
    const out: Record<string, LogLine[]> = {};
    for (const [id, arr] of this.logHistory.entries()) {
      if (arr.length > 0 && this.configById.has(id)) {
        out[id] = arr.slice();
      }
    }
    return out;
  }

  init(io: IOServer): void {
    this.cancelStarts();
    this.stopping = null;
    this.botLogRevision++;
    this.lastDailySaveAt = 0;
    this.lastSessionHeartbeatSaveAt = 0;
    this.io = io;
    this.configs = loadBots().map((c) => {
      if (c?.settings?.savedLocations !== undefined) {
        const cleaned = sanitizeSavedLocations(c.settings.savedLocations);
        c.settings = { ...c.settings, savedLocations: cleaned ?? [] };
      }
      return c;
    });
    this.configById = new Map(this.configs.map((c) => [c.id, c]));
    if (this.botLogsSaveTimer) {
      clearTimeout(this.botLogsSaveTimer);
      this.botLogsSaveTimer = null;
    }
    this.botLogsSaveDueAt = 0;
    this.botLogsDirty = false;
    this.logHistory.clear();
    this.recentChat.clear();
    this.recentOps.clear();
    let maxEid = 0;
    const loadedLogs = loadBotLogs();
    if (loadedLogs?.bots && typeof loadedLogs.bots === "object") {
      for (const [id, rawLines] of Object.entries(loadedLogs.bots)) {
        const cfg = this.configById.get(id);
        if (!cfg || !Array.isArray(rawLines) || rawLines.length === 0) continue;
        const cap = cfg.settings?.lite ? MAX_LITE_LOG_HISTORY : MAX_LOG_HISTORY;
        const cleaned: LogLine[] = [];
        for (const raw of rawLines) {
          if (!raw || typeof raw !== "object" || typeof raw.text !== "string") continue;
          const line: LogLine = {
            time: typeof raw.time === "string" ? raw.time : "",
            text: raw.text,
          };
          if (typeof raw.eid === "number" && Number.isFinite(raw.eid)) {
            line.eid = raw.eid;
            if (raw.eid > maxEid) maxEid = raw.eid;
          }
          if (
            raw.level === "info" ||
            raw.level === "warn" ||
            raw.level === "error" ||
            raw.level === "chat" ||
            raw.level === "actionbar"
          ) {
            line.level = raw.level;
          }
          if (raw.kind === "death" || raw.kind === "kick") line.kind = raw.kind;
          if (Array.isArray(raw.segments) && raw.segments.length > 0) line.segments = raw.segments;
          cleaned.push(Object.freeze(line));
        }
        if (cleaned.length > 0) {
          this.logHistory.set(id, cleaned.length > cap ? cleaned.slice(cleaned.length - cap) : cleaned);
        }
      }
    }
    const savedNext =
      typeof loadedLogs?.nextEid === "number" && Number.isFinite(loadedLogs.nextEid) ? loadedLogs.nextEid : 1;
    this.nextLogEid = Math.max(1, savedNext, maxEid + 1);
    this.dailyOnline = new DailyOnlineTracker({ initial: loadDailyOnline() });
    if (this.dailyOnlineTimer) clearInterval(this.dailyOnlineTimer);
    this.dailyOnlineTimer = setInterval(() => this.tickDailyOnline(false), 30_000);
    this.dailyOnlineTimer.unref?.();
    if (this.sessionSaveTimer) {
      clearTimeout(this.sessionSaveTimer);
      this.sessionSaveTimer = null;
    }
    this.shuttingDownReason = null;
    this.sessionLog = new SessionLogTracker({ initial: loadSessionLogs() });
    if (this.sessionLog.isDirty()) {
      this.scheduleSessionLogSave(1000);
    }
    logger.info(`[BotManager] 已加载 ${this.configs.length} 个机器人配置`);
  }

  private scheduleSessionLogSave(delayMs = 2000): void {
    if (this.shuttingDownReason || this.sessionSaveTimer !== null) return;
    this.sessionSaveTimer = setTimeout(() => {
      this.sessionSaveTimer = null;
      void this.writeSessionLogs();
    }, delayMs);
    this.sessionSaveTimer.unref?.();
  }

  markShuttingDown(reason = "引擎重启/关闭"): void {
    this.shuttingDownReason = reason;
    this.cancelStarts();
    if (this.dailyOnlineTimer) clearInterval(this.dailyOnlineTimer);
    if (this.botLogsSaveTimer) clearTimeout(this.botLogsSaveTimer);
    if (this.sessionSaveTimer) clearTimeout(this.sessionSaveTimer);
    this.dailyOnlineTimer = null;
    this.botLogsSaveTimer = null;
    this.sessionSaveTimer = null;
    this.botLogsSaveDueAt = 0;
  }

  shutdown(): Promise<boolean> {
    if (this.stopping) return this.stopping;
    this.markShuttingDown();
    this.stopping = Promise.resolve().then(async () => {
      let stopped = true;
      for (const inst of this.bots.values()) {
        try {
          inst.stop();
          if (inst.retryRulePackSave?.() === false) {
            stopped = false;
            logger.error("关停时未能保存规则包统计", inst.config.id);
          }
        } catch (error) {
          stopped = false;
          logger.error("关闭机器人失败", error);
        }
      }
      const now = Date.now();
      this.dailyOnline.advanceAll([], now);
      this.sessionLog.closeAllOpen(now, "restart", this.shuttingDownReason || "引擎重启/关闭");
      const observations = drainSnapshots();
      for (let attempt = 0; attempt < 2; attempt++) {
        await Promise.all([this.writeDailyOnline(), this.writeBotLogs(), this.writeSessionLogs()]);
        if (!this.dailyOnline.isDirty() && !this.botLogsDirty && !this.sessionLog.isDirty()) break;
      }
      const saved = await observations;
      return stopped && saved && !this.dailyOnline.isDirty() && !this.botLogsDirty && !this.sessionLog.isDirty();
    });
    return this.stopping;
  }

  private async writeSessionLogs(): Promise<boolean> {
    const tracker = this.sessionLog;
    if (!tracker.isDirty()) return true;
    const revision = tracker.revision;
    const saved = await queueSessionLogs(tracker.snapshotForDisk());
    if (tracker === this.sessionLog) {
      if (saved) {
        tracker.markSaved(revision);
        this.lastSessionHeartbeatSaveAt = Date.now();
      } else if (tracker.isDirty()) this.scheduleSessionLogSave(15_000);
    }
    return saved;
  }

  flushSessionLogs(): boolean {
    if (this.sessionSaveTimer !== null) {
      clearTimeout(this.sessionSaveTimer);
      this.sessionSaveTimer = null;
    }
    if (this.shuttingDownReason) {
      this.sessionLog.closeAllOpen(Date.now(), "restart", this.shuttingDownReason);
    }
    if (!this.sessionLog.isDirty()) return true;
    const written = saveSessionLogs(this.sessionLog.snapshotForDisk());
    if (written) {
      this.sessionLog.markSaved();
      this.lastSessionHeartbeatSaveAt = Date.now();
      return true;
    }
    this.scheduleSessionLogSave(15_000);
    return false;
  }

  private handleSessionEvent(
    id: string,
    ev: { type: "online" | "offline"; at: number; host?: string; reason?: string; detail?: string | null },
  ): void {
    if (ev.type === "online") {
      this.sessionLog.recordOnline(id, ev.at, ev.host);
      this.dailyOnline.syncOne(id, true, ev.at);
      this.scheduleSessionLogSave(2000);
      return;
    }
    const reason: BotSessionEndReason = this.shuttingDownReason
      ? "restart"
      : ev.reason === "kick" ||
          ev.reason === "stop" ||
          ev.reason === "timeout" ||
          ev.reason === "restart" ||
          ev.reason === "error"
        ? ev.reason
        : "disconnect";
    const detail = this.shuttingDownReason || ev.detail || null;
    this.sessionLog.recordOffline(id, ev.at, reason, detail);
    this.dailyOnline.syncOne(id, false, ev.at);
    this.scheduleSessionLogSave(2000);
  }

  getSessionHistory(id: string): BotSessionHistory | null {
    const cfg = this.configById.get(id);
    if (!cfg) return null;
    const inst = this.bots.get(id);
    const bot = inst?.bot;
    // biome-ignore lint/complexity/useOptionalChain: 保留 inst 别名判断防止 TS 误报
    const online = !!(inst && bot && bot.entity);
    return {
      botId: id,
      online,
      currentOnlineAt: this.sessionLog.getCurrentOnlineAt(id) ?? (online && inst.spawnedAt ? inst.spawnedAt : null),
      todayOnlineSec: this.dailyOnline.getTodaySec(id, online),
      sessions: this.sessionLog.getSessions(id),
    };
  }

  clearSessionHistory(id: string): "ok" | "not_found" | "persist_failed" {
    if (!this.configById.has(id)) return "not_found";
    if (this.sessionLog.clearHistory(id)) {
      if (!this.flushSessionLogs()) return "persist_failed";
    }
    return "ok";
  }

  private getOnlineIds(): string[] {
    const ids: string[] = [];
    for (const [id, inst] of this.bots.entries()) {
      if (inst?.bot?.entity) ids.push(id);
    }
    return ids;
  }

  private async writeDailyOnline(): Promise<boolean> {
    const tracker = this.dailyOnline;
    if (!tracker.isDirty()) return true;
    const data = tracker.snapshotForDisk();
    const revision = tracker.revision;
    const saved = await queueDailyOnline(data);
    if (saved && tracker === this.dailyOnline) {
      tracker.markSaved(revision);
      this.lastDailySaveAt = Date.now();
    }
    return saved;
  }

  private tickDailyOnline(forceSave: boolean): void {
    const now = Date.now();
    const onlineIds = this.getOnlineIds();
    const { changed, dirty } = this.dailyOnline.advanceAll(onlineIds);
    if (dirty && (forceSave || changed || now - this.lastDailySaveAt >= 60_000)) {
      if (!forceSave) void this.writeDailyOnline();
      else {
        try {
          saveDailyOnline(this.dailyOnline.snapshotForDisk());
          this.dailyOnline.markSaved();
          this.lastDailySaveAt = now;
        } catch (error) {
          logger.error("保存每日在线时间失败", error);
        }
      }
    }
    // 定期刷新未闭合会话的 lastSeenAt 心跳并落盘，避免异常强制退出现象下会话仅记几秒
    if (onlineIds.length > 0 && this.sessionLog.touchOnline(onlineIds, now)) {
      if (forceSave || now - this.lastSessionHeartbeatSaveAt >= 60_000) {
        this.scheduleSessionLogSave(1000);
      }
    }
  }

  flushDailyOnline(): void {
    this.tickDailyOnline(true);
  }

  private resolveBotForPayload(botId: string | undefined, payload: any): BotConfig | undefined {
    const id = botId || payload?._bid;
    return id ? this.findById(id) : this.findByUsername(payload?.user);
  }

  // ============ 广播 + 事件翻译 ============
  // botId 给定时，把它注入每个事件 payload（_bid），翻译层据此按「ID」路由，
  // 从而支持同一用户名挂在不同服务器（addBot 允许同名不同 host）。
  private makeBroadcaster(botId?: string): EmitChain {
    const self = this;
    const statusRoute = botId ? { _bid: botId } : undefined;
    const chain: EmitChain = {
      hasClients: () => self.hasClients(),
      to: () => chain,
      emit(event: string, payload: any) {
        if (botId && !self.configById.has(botId)) return;
        const hasWatchers = self.hasClients();
        // 日志与错误不受「是否有前端观看」门控：引擎后台挂机期间始终持续写入缓冲与落盘，
        // 用户随时打开页面即可看到重连/掉线/错误历史。
        if (event === "log") {
          const cfg = self.resolveBotForPayload(botId, payload);
          const level = self.normalizeLogLevel(payload);
          const isMsg = level === "chat" || level === "actionbar";
          const text = typeof payload?.msg === "string" ? payload.msg : String(payload?.msg ?? "");
          const time = typeof payload?.time === "string" ? payload.time : new Date().toLocaleTimeString();
          const important =
            !!payload?.important || level === "warn" || level === "error" || !!payload?.kind;
          let recorded: LogLine | null = null;
          if (cfg) {
            self.pushLine(isMsg ? self.recentChat : self.recentOps, cfg.id, text);
            recorded = self.recordBotLog(
              cfg,
              {
                time,
                text,
                level,
                segments: payload?.segments,
                kind: payload?.kind,
              },
              important,
            );
          }
          if (!hasWatchers) return;
          self.io.emit(ServerEvents.BOT_LOG, {
            id: cfg?.id ?? null,
            line: recorded ?? {
              time,
              text,
              level,
              segments: payload?.segments,
              kind: payload?.kind,
            },
          });
          return;
        }
        if (event === "bot_error") {
          const cfg = self.resolveBotForPayload(botId, payload);
          const errorText =
            typeof payload?.error === "string" ? payload.error : String(payload?.error ?? "");
          const recorded =
            cfg && errorText
              ? self.recordBotLog(
                  cfg,
                  {
                    time: new Date().toLocaleTimeString(),
                    text: errorText,
                    level: "error",
                  },
                  true,
                )
              : null;
          if (!hasWatchers) return;
          self.io.emit(ServerEvents.BOT_ERROR, {
            id: cfg?.id ?? null,
            error: payload?.error,
            ...(recorded?.eid !== undefined ? { eid: recorded.eid } : {}),
          });
          return;
        }
        // 无人连接时的无损短路：跳过 status/模块透传的 BotSummary 构造与 Socket.IO 序列化/派发。
        if (!hasWatchers) return;
        const bound = botId && payload && typeof payload === "object";
        const t = event === "status" ? self.translate(event, bound ? statusRoute : payload) : null;
        if (t) self.io.emit(t.event, t.payload);
        else {
          // 防漂移护栏：透传事件必须是 UI 已知消费的（engine.ts 监听清单）。
          // 不在名单 → 大概率是「引擎发了、前端没人听」的死推送，警告一次但照常透传（不拦截，避免误杀）。
          // status/log/bot_error 属 translate 管辖——查不到 cfg（bot 刚删的竞态）才落到这里，不算漂移，豁免告警。
          const TRANSLATED = event === "status" || event === "log" || event === "bot_error";
          if (!TRANSLATED && !PASSTHROUGH_EVENTS.has(event) && !warnedPassthrough.has(event)) {
            warnedPassthrough.add(event);
            logger.warn(`[broadcast] 透传了 UI 未知事件 "${event}"——若是新增事件请加入 PASSTHROUGH_EVENTS 白名单，否则它没有任何前端消费者`);
          }
          self.io.emit(event, bound ? { ...payload, _bid: botId } : payload); // 模块专属事件原样透传（Phase 4 UI 消费）
        }
      },
      // 借真实 IOServer 暴露连接数：广播壳本身不持连接，hasWatchers() 据此判断「是否有人在看」。
      get engine() {
        return self.io?.engine;
      },
    };
    return chain;
  }

  /** 把复用代码的旧事件名翻译成新协议事件（带 botId）。优先按实例 ID(_bid) 路由，回退用户名。 */
  private translate(event: string, payload: any): { event: string; payload: unknown } | null {
    if (event === "status") {
      const cfg = this.resolveBotForPayload(undefined, payload);
      if (!cfg) return null;
      return { event: ServerEvents.BOT_STATUS, payload: { bot: this.buildSummary(cfg) } };
    }
    return null;
  }

  // ============ 查询 ============
  getConfigs(): BotConfig[] {
    return this.configs;
  }
  getInstance(id: string): BotInstance | undefined {
    return this.bots.get(id);
  }
  private findByUsername(username?: string): BotConfig | undefined {
    if (!username) return undefined;
    return this.configs.find((c) => c.username === username);
  }
  private findById(id?: string): BotConfig | undefined {
    if (!id) return undefined;
    return this.configById.get(id);
  }

  buildSnapshot(): BotSummary[] {
    if (this.configs.length < 2) return this.configs.map((cfg) => this.buildSummary(cfg));
    if (!hasRulePacks()) return this.configs.map((cfg) => this.summarize(cfg));
    const revisions = new Map<string, string>();
    return this.configs.map((cfg) => this.summarize(cfg, resolveRulePacksForBot(cfg), revisions));
  }

  private isReconnecting(inst: BotInstance | undefined, online: boolean): boolean {
    return !!inst && !online && !inst.isExplicitlyQuitting && !inst.destroyed && !inst._fatalReason &&
      inst.config.settings?.autoReconnect !== false && inst._reconnectMode !== "exhausted" &&
      (inst.reconnectAttempts > 0 || !!inst._reconnectMode);
  }

  healthCounts(): { total: number; online: number; reconnecting: number } {
    let online = 0;
    let reconnecting = 0;
    for (const cfg of this.configs) {
      const inst = this.bots.get(cfg.id);
      if (inst?.bot?.entity) online++;
      else if (this.isReconnecting(inst, false)) reconnecting++;
    }
    return { total: this.configs.length, online, reconnecting };
  }

  buildSummary(cfg: BotConfig): BotSummary {
    return this.summarize(cfg, resolveRulePacksForBot(cfg));
  }

  private summarize(
    cfg: BotConfig,
    packs?: { id: string; name: string }[],
    revisions?: Map<string, string>,
  ): BotSummary {
    const inst = this.bots.get(cfg.id);
    const bot = inst?.bot;
    // 显式带上 inst：TS 靠这个别名条件把后文的 inst 收窄为非空（bot 存在必然 inst 存在）
    // biome-ignore lint/complexity/useOptionalChain: 换成 bot?.entity 会断掉 TS 的别名收窄链（inst 变 possibly undefined）
    const online = !!(inst && bot && bot.entity);
    this.dailyOnline.syncOne(cfg.id, online);
    const activeRulePacks = packs?.length ? packs.map(({ id, name }) => {
      let rev = revisions?.get(id);
      if (rev === undefined) {
        rev = getRulePackRev(id) as string;
        revisions?.set(id, rev);
      }
      return { id, name, rev };
    }) : undefined;
    return {
      id: cfg.id,
      username: cfg.username,
      host: cfg.host,
      serverAdapter: getServerAdapter(cfg)?.summary?.(cfg),
      ...(activeRulePacks && { activeRulePacks }),
      connEpoch: inst?._connEpoch || 0,
      // 在线时报真实协商版本（auto 模式下 cfg.version 只是 "auto"，贴图地址等要用真版本）
      version: (online && bot.version) || (cfg.version !== "auto" ? cfg.version : undefined),
      note: cfg.note ?? null,
      uptime: online ? Math.floor((Date.now() - (inst.spawnedAt || Date.now())) / 1000) : null,
      todayOnlineSec: this.dailyOnline.getTodaySec(cfg.id, online),
      online,
      health: online ? Math.round(bot.health) : null,
      maxHealth: online ? maxHealthOf(bot) : null,
      food: online ? Math.round(bot.food) : null,
      level: online ? (bot.experience ? bot.experience.level : 0) : null,
      ping: online && typeof bot.player?.ping === "number" ? bot.player.ping : null,
      pos: online
        ? {
            x: Math.floor(bot.entity.position.x),
            y: Math.floor(bot.entity.position.y),
            z: Math.floor(bot.entity.position.z),
          }
        : null,
      modules: inst
        ? {
            combat: !!(inst.combatConfig?.enabled),
            fishing: !!inst.fishingActive,
            automine: !!(inst.autoMineTask?.active),
            autofarm: !!(inst.farmTask?.active),
            mobhunter: !!(inst.mobHunterTask?.active),
            follow: !!(inst.followTask?.active),
            trashcleaner: !!(inst.trashCleanerTask?.active),
            autochat: !!(inst.autoChatTask?.active),
            playerwatch: !!(inst.playerWatchTask?.active),
            script:
              (inst._runningScript?.name) ||
              (inst._customJs && `JS:${inst._customJs.name}`) ||
              null,
          }
        : {},
      // 「重连中」必须同时满足：有重试计数、不在线、且不是用户主动停止/致命断开——
      // 后两种状态不会再重连，显示「重连中」是骗人的（手动停止后假显示就是这里的历史 bug）
      reconnecting: this.isReconnecting(inst, online),
      lite: !!cfg.settings?.lite,
      fatalReason: (inst?._fatalReason) || null,
      // 瘦身：summary 只带地点元信息（列表展示用），完整 steps 在编辑/录制时经 ack 单独获取——
      // 移动中每 2s 一次的 BOT_STATUS 若携带录制好的到达脚本（可达数 KB/地点）纯属重复广播。
      savedLocations: summarizeLocations(inst?.savedLocations || cfg.settings?.savedLocations),
    };
  }

  // ============ 生命周期 ============
  /** BotInstance 期望的 config 形态（username/host/version/password/settings）。 */
  private toInstanceConfig(cfg: BotConfig): any {
    return {
      id: cfg.id,
      username: cfg.username,
      host: cfg.host,
      port: cfg.port,
      version: cfg.version,
      auth: cfg.auth, // 修复：之前漏传 → 微软/正版账号会被当 offline 跑
      password: cfg.loginPassword,
      loginCommand: cfg.loginCommand,
      settings: cfg.settings,
      ownerId: undefined,
    };
  }

  private persist(): void {
    if (!this.batchingSettings) saveBots(this.configs);
  }

  updateModuleSettings(update: () => void): void {
    if (this.batchingSettings) {
      update();
      return;
    }
    this.batchingSettings = true;
    try {
      update();
    } finally {
      this.batchingSettings = false;
    }
    this.persist();
  }

  /** 供 API 层在修改 settings 后落盘。 */
  save(): void {
    this.persist();
  }

  // ============ 配置导入导出（备份 / 迁移 / 分享） ============
  /** 导出全部配置为一个包（含明文密码——完整备份，属敏感文件）。 */
  exportData(): DataBundle {
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      bots: this.configs,
      scripts: this.loadScripts(),
      customScripts: this.loadCustomScripts(),
      rulePacks: getAllRulePacks(),
    };
  }

  /** 合并导入：按 用户名@host:port 去重加 bot、按名字加脚本，不删现有（无损）。返回各类新增数。 */
  importData(bundle: DataBundle): { bots: number; scripts: number; customScripts: number } {
    let bots = 0;
    // 导入上限：一次最多新增 200 只（批量假人场景够用）。此前无上限，一个恶意/损坏的
    // bundle 能一次触发上万个 createBot 把引擎打挂（scheduler/脚本步数都有上限，唯独这里漏了）
    const MAX_IMPORT_BOTS = 200;
    const MAX_IMPORT_SCRIPTS = 500;
    const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
    if (Array.isArray(bundle.bots)) {
      const next = this.configs.slice();
      for (const b of bundle.bots) {
        if (bots >= MAX_IMPORT_BOTS) {
          logger.warn(`[BotManager] 导入已达单次上限 ${MAX_IMPORT_BOTS} 只，其余忽略`);
          break;
        }
        const username = typeof b?.username === "string" ? b.username.trim() : "";
        let host = typeof b?.host === "string" ? b.host.trim() : "";
        if (!username || !host) continue;
        let port = Number(b.port) || 25565;
        const hp = host.match(/^([^:]+):(\d{1,5})$/);
        if (hp) {
          host = hp[1];
          port = Number(hp[2]);
        }
        if (next.some((c) => c.username === username && c.host === host && (c.port || 25565) === port)) {
          continue; // 已存在则跳过（同域名不同端口允许分别挂机）
        }
        if (validateBotInput({ ...b, username, host, port })) continue; // 非法配置(端口/长度)跳过
        // 按白名单字段重建（与 addBot 同口径，API-7）：原样 spread 会把 bundle 里的任意顶层键
        // 和未消毒的 settings 整对象灌进引擎状态和 bots.json——导入是唯一旁路，损坏/恶意的
        // 备份文件可借此夹带任意键。settings 同样过 sanitizeSettingsPatch。
        const auth = b.auth === "microsoft" ? "microsoft" : "offline";
        const cfg: BotConfig = {
          id: randomUUID(), // 新 id，避免与现有冲突
          username,
          host,
          port,
          version: typeof b.version === "string" && b.version.trim() ? b.version.trim() : "auto",
          auth,
          loginPassword: auth === "offline" && typeof b.loginPassword === "string" && b.loginPassword ? b.loginPassword : undefined,
          loginCommand: auth === "offline" && typeof b.loginCommand === "string" && b.loginCommand.trim() ? b.loginCommand.trim() : undefined,
          note: typeof b.note === "string" ? b.note : undefined,
          settings: { combat: false, fishing: false, reconnectDelay: 5, schedules: [], ...sanitizeSettingsPatch(b.settings) },
        };
        next.push(cfg);
        bots++;
      }
      const added = next.slice(this.configs.length);
      if (bots) {
        saveBots(next);
        this.configs = next;
        for (const cfg of added) this.configById.set(cfg.id, cfg);
      }
      // 按 host 错峰登录（与 startAll 同策略），避免导入数十只假人瞬间打爆 CPU/触发服端防压测限流
      const perHostCount: Record<string, number> = {};
      for (const cfg of added) {
        if (cfg.settings?.autoStart === false) continue;
        const hostKey = `${cfg.host}:${cfg.port || 25565}`;
        const n = perHostCount[hostKey] ?? 0;
        perHostCount[hostKey] = n + 1;
        if (n === 0) {
          this.spawn(cfg);
        } else {
          this.scheduleStart(cfg, n * 1500);
        }
      }
    }
    let scripts = 0;
    if (bundle.scripts && typeof bundle.scripts === "object" && !Array.isArray(bundle.scripts)) {
      const lib = this.loadScripts();
      for (const [name, s] of Object.entries(bundle.scripts)) {
        if (scripts >= MAX_IMPORT_SCRIPTS) break;
        if (!name || name.length > 120 || FORBIDDEN_KEYS.has(name)) continue;
        if (!s || typeof s !== "object") continue;
        if (!Object.hasOwn(lib, name)) {
          lib[name] = s;
          scripts++;
        }
      }
      this.saveScripts(lib);
      this.eachInstance((inst) => inst.preloadScripts?.(lib));
    }
    let customScripts = 0;
    if (bundle.customScripts && typeof bundle.customScripts === "object" && !Array.isArray(bundle.customScripts)) {
      const lib = this.loadCustomScripts();
      for (const [name, s] of Object.entries(bundle.customScripts)) {
        if (customScripts >= MAX_IMPORT_SCRIPTS) break;
        if (!name || name.length > 120 || FORBIDDEN_KEYS.has(name)) continue;
        if (!s || typeof s !== "object") continue;
        if (!Object.hasOwn(lib, name)) {
          lib[name] = s;
          customScripts++;
        }
      }
      this.saveCustomScripts(lib);
    }
    if (Array.isArray(bundle.rulePacks)) {
      for (const pack of bundle.rulePacks.slice(0, 32)) {
        try {
          saveRulePackStore(pack);
        } catch (e: any) {
          logger.warn(`[BotManager] 跳过无效导入规则包: ${e?.message ?? e}`);
        }
      }
      this.refreshRulePacks();
    }
    return { bots, scripts, customScripts };
  }

  /** 重新扫描规则包目录并通知全部在线实例热更新。 */
  refreshRulePacks(): any[] {
    const list = reloadRulePackStore();
    this.eachInstance((inst) => inst.reloadRulePacks?.());
    if (this.io && this.hasClients()) {
      this.io.emit(ServerEvents.BOTS_SNAPSHOT, { bots: this.buildSnapshot() });
    } else if (this.io) {
      for (const { id } of this.configs) this.dailyOnline.syncOne(id, !!this.bots.get(id)?.bot?.entity);
    }
    return list;
  }

  // ============ 脚本库 ============
  loadScripts(): Record<string, any> {
    return loadScriptsFile() as Record<string, any>;
  }
  saveScripts(scripts: Record<string, any>): void {
    saveScriptsFile(scripts);
  }
  loadCustomScripts(): Record<string, any> {
    return loadCustomScriptsFile() as Record<string, any>;
  }
  saveCustomScripts(scripts: Record<string, any>): void {
    saveCustomScriptsFile(scripts);
  }
  /** 遍历所有活跃在线实例（跳过已停止/销毁的旧壳，防止热更新重新拉起规则定时器）。 */
  eachInstance(fn: (inst: BotInstance) => void): void {
    for (const inst of this.bots.values()) {
      if (!inst?.bot || inst.isExplicitlyQuitting || inst.destroyed) continue;
      try {
        fn(inst);
      } catch {
        /* 单个实例失败不影响其他 */
      }
    }
  }

  addBot(input: BotConfigInput): BotConfig {
    const username = typeof input?.username === "string" ? input.username.trim() : "";
    let host = typeof input?.host === "string" ? input.host.trim() : "";
    if (!username || !host) throw new Error("用户名和服务器地址必填");
    const verr = validateBotInput({ ...input, username, host }); // API-6
    if (verr) throw new Error(verr);
    // 地址里带端口（mc.example.com:30066）→ 自动拆分，端口以地址里的为准
    let port = input.port;
    const hp = host.match(/^([^:]+):(\d{1,5})$/);
    if (hp) {
      host = hp[1];
      port = Number(hp[2]);
    }
    const resolvedPort = port ?? 25565;
    const dup = this.configs.find(
      (c) => c.username === username && c.host === host && (c.port || 25565) === resolvedPort,
    );
    if (dup) {
      const addr = resolvedPort === 25565 ? host : `${host}:${resolvedPort}`;
      throw new Error(`机器人 ${username}@${addr} 已存在`);
    }

    const auth = input.auth ?? "offline";
    const cfg: BotConfig = {
      id: randomUUID(),
      username,
      host,
      port: resolvedPort,
      // 版本不填 = "auto"：连接前 ping 服务器自动识别（mineflayer 原生支持），不再瞎猜默认版本
      version: input.version?.trim() || "auto",
      auth,
      loginPassword: auth === "offline" && input.loginPassword ? input.loginPassword : undefined,
      loginCommand: auth === "offline" ? input.loginCommand?.trim() || undefined : undefined,
      note: input.note,
      // 合并默认值：即便前端只传了重连相关键，也保留 combat/fishing/schedules 等默认，不被整体替换。
      // API-7：客户端 settings 同样走白名单挑键 + 类型校验，避免新增机器人时把任意键灌进引擎状态/持久化。
      settings: { combat: false, fishing: false, reconnectDelay: 5, schedules: [], ...sanitizeSettingsPatch(input.settings) },
    };
    saveBots([...this.configs, cfg]);
    this.configs.push(cfg);
    this.configById.set(cfg.id, cfg);
    this.spawn(cfg);
    return cfg;
  }

  deleteBot(id: string): boolean {
    if (!this.configById.has(id)) return false;
    const remaining = this.configs.filter((config) => config.id !== id);
    saveBots(remaining);
    this.configs = remaining;
    this.configById.delete(id);
    this.cancelStart(id);
    const inst = this.bots.get(id);
    if (inst) {
      try {
        inst.stop();
      } catch (e: any) {
        logger.error(`[BotManager] 停止失败:`, e?.message);
      }
      this.bots.delete(id);
    }
    this.dropLogs(id); // CORE-2/API-8: 回收 per-bot 聊天/操作/历史日志缓冲，避免删后残留键
    if (this.logHistory.delete(id)) {
      this.botLogsDirty = true;
      this.botLogRevision++;
      this.scheduleBotLogsSave(1000);
    }
    if (this.sessionLog.removeBot(id)) {
      this.scheduleSessionLogSave(1000);
    }
    this.dailyOnline.remove(id);
    this.flushDailyOnline();
    if (this.hasClients()) this.io.emit(ServerEvents.BOT_DELETED, { id });
    return true;
  }

  updateBot(
    id: string,
    patch: Partial<BotConfigInput> & { loginPassword?: string | null; clearLoginPassword?: boolean },
  ): boolean {
    const stored = this.configById.get(id);
    if (!stored) return false;
    const cfg = { ...stored };
    const verr = validateBotInput(patch); // API-6（BOT_UPDATE handler 已 try/catch 接住）
    if (verr) throw new Error(verr);
    let reconnect = false;
    const prevUsername = cfg.username;
    const prevHost = cfg.host;
    const prevPort = cfg.port || 25565;
    const prevAuth = cfg.auth;
    const chg = <K extends keyof BotConfig>(k: K, v: BotConfig[K]) => {
      if (v !== undefined && v !== cfg[k]) {
        cfg[k] = v;
        reconnect = true;
      }
    };
    const nextUsername = typeof patch.username === "string" ? patch.username.trim() : undefined;
    if (patch.username !== undefined && !nextUsername) throw new Error("用户名不能为空");
    // 地址里带端口（mc.example.com:30066）→ 自动拆分（与 addBot 同规则）
    let pHost = typeof patch.host === "string" ? patch.host.trim() : patch.host;
    let pPort = patch.port;
    if (typeof pHost === "string") {
      const hp = pHost.match(/^([^:]+):(\d{1,5})$/);
      if (hp) {
        pHost = hp[1];
        pPort = Number(hp[2]);
      }
      if (!pHost) throw new Error("服务器地址不能为空");
    }
    const targetUser = nextUsername ?? cfg.username;
    const targetHost = typeof pHost === "string" ? pHost : cfg.host;
    const targetPort = (typeof pPort === "number" ? pPort : cfg.port) || 25565;
    if (
      this.configs.some(
        (c) => c.id !== id && c.username === targetUser && c.host === targetHost && (c.port || 25565) === targetPort,
      )
    ) {
      const addr = targetPort === 25565 ? targetHost : `${targetHost}:${targetPort}`;
      throw new Error(`机器人 ${targetUser}@${addr} 已存在`);
    }
    chg("username", nextUsername as any);
    chg("host", pHost as any);
    chg("port", pPort as any);
    // 版本清空 = 回到自动识别
    chg("version", (typeof patch.version === "string" ? patch.version.trim() || "auto" : patch.version) as any);
    chg("auth", patch.auth as any);

    const identityChanged =
      cfg.username !== prevUsername ||
      cfg.host !== prevHost ||
      (cfg.port || 25565) !== prevPort ||
      cfg.auth !== prevAuth;
    const hasNewPassword = typeof patch.loginPassword === "string" && patch.loginPassword.length > 0;
    const wantsClear =
      patch.clearLoginPassword === true || patch.loginPassword === null || cfg.auth === "microsoft";

    if (wantsClear) {
      if (cfg.loginPassword !== undefined) reconnect = true;
      cfg.loginPassword = undefined;
      if (cfg.settings?.registered) {
        cfg.settings = { ...cfg.settings, registered: false };
      }
    } else if (hasNewPassword) {
      chg("loginPassword", patch.loginPassword as any);
      if (identityChanged && cfg.settings?.registered) {
        cfg.settings = { ...cfg.settings, registered: false };
      }
    } else if (identityChanged) {
      // 换服、换号或切认证方式未显式填新密码时，绝不继续发送旧服务器/旧身份凭据
      if (cfg.loginPassword !== undefined) reconnect = true;
      cfg.loginPassword = undefined;
      if (cfg.settings?.registered) {
        cfg.settings = { ...cfg.settings, registered: false };
      }
    }

    if (cfg.auth === "microsoft") {
      if (cfg.loginCommand !== undefined) {
        cfg.loginCommand = undefined;
        reconnect = true;
      }
    } else if (typeof patch.loginCommand === "string") {
      const v = patch.loginCommand.trim() || undefined;
      if (v !== cfg.loginCommand) {
        cfg.loginCommand = v;
        reconnect = true;
      }
    }
    // 备注是纯展示字段，改它不必重连
    if (patch.note !== undefined) cfg.note = patch.note;
    // settings 合并：API-7——只按白名单挑出引擎已知键 + 基本类型校验后再覆盖，
    // 既保留模块配置/定时/地点等其它设置（避免整体替换抹掉），也挡任意客户端键灌进引擎状态/持久化。
    if (patch.settings && typeof patch.settings === "object") {
      const prevSettings = cfg.settings || {};
      const cleaned = sanitizeSettingsPatch(patch.settings);
      cfg.settings = { ...prevSettings, ...cleaned };
      // 影响建连/插件集/视距的核心配置变更需要重建实例才能真正生效
      if (
        ("lite" in cleaned && !!cleaned.lite !== !!prevSettings.lite) ||
        ("viewDistance" in cleaned && cleaned.viewDistance !== prevSettings.viewDistance) ||
        ("forge" in cleaned && !!cleaned.forge !== !!prevSettings.forge)
      ) {
        reconnect = true;
      }
    }
    saveBots(this.configs.map((config) => config === stored ? cfg : config));
    const previousSettings = stored.settings;
    Object.assign(stored, cfg);
    // 仅在连接参数变化时重建实例
    const had = this.bots.get(id);
    if (had && !reconnect && cfg.settings && previousSettings !== cfg.settings) {
      had.config.settings = cfg.settings;
      had.refreshScheduler?.();
      had.maxReconnectAttempts = cfg.settings.maxReconnectAttempts ?? 0;
      if (cfg.settings.autoReconnect === false) cancelAutomaticReconnect(had);
      if (!!cfg.settings.allowDig !== !!previousSettings?.allowDig) had.applyMovements?.();
    }
    if (had && reconnect) {
      try {
        had.stop();
      } catch {
        /* ignore */
      }
      this.bots.delete(id);
      this.dropLogs(id);
      this.spawn(stored);
    }
    return true;
  }

  reconnect(id: string): void {
    if (this.shuttingDownReason) return;
    this.cancelStart(id);
    const inst = this.bots.get(id);
    if (inst?.reconnect) inst.reconnect();
    else {
      const cfg = this.configs.find(c => c.id === id);
      if (cfg) this.spawn(cfg);
    }
  }

  stop(id: string): void {
    this.cancelStart(id);
    const inst = this.bots.get(id);
    if (inst?.stop) inst.stop();
    this.dailyOnline.syncOne(id, false);
    this.flushDailyOnline();
  }

  /** 系统网络切换/恢复通知：对正在等待重连退避或建连卡死的机器人按 host 错峰立即触发恢复。 */
  notifyNetworkChanged(): { nudged: number } {
    const perHostCount: Record<string, number> = {};
    let nudged = 0;
    for (const inst of this.bots.values()) {
      const hostKey = `${inst.config?.host || ""}:${inst.config?.port || 25565}`;
      const n = perHostCount[hostKey] ?? 0;
      if (inst.onNetworkChanged?.(n * 500)) {
        perHostCount[hostKey] = n + 1;
        nudged++;
      }
    }
    return { nudged };
  }

  private spawn(cfg: BotConfig): void {
    if (this.shuttingDownReason || this.bots.has(cfg.id)) return;
    try {
      const inst = new BotInstanceClass(
        this.toInstanceConfig(cfg),
        this.makeBroadcaster(cfg.id),
        () => this.persist(),
        () => this.loadScripts(), // 冷启动预载全局脚本库（修复重启后定时脚本/触发器不续跑）
      );
      inst.onSessionEvent = (ev) => this.handleSessionEvent(cfg.id, ev);
      this.bots.set(cfg.id, inst);
      logger.info(`[BotManager] ${cfg.username}@${cfg.host} 已创建`);
    } catch (e: any) {
      logger.error(`[BotManager] 创建失败:`, e?.message);
    }
  }

  private cancelStart(id: string): void {
    const timer = this.pendingStarts.get(id);
    if (timer) clearTimeout(timer);
    this.pendingStarts.delete(id);
  }

  private cancelStarts(): void {
    for (const timer of this.pendingStarts.values()) clearTimeout(timer);
    this.pendingStarts.clear();
  }

  private scheduleStart(cfg: BotConfig, delay: number): void {
    if (this.shuttingDownReason || this.pendingStarts.has(cfg.id) || this.bots.has(cfg.id)) return;
    const timer = setTimeout(() => {
      this.pendingStarts.delete(cfg.id);
      if (this.configById.get(cfg.id) === cfg) this.spawn(cfg);
    }, delay);
    timer.unref?.();
    this.pendingStarts.set(cfg.id, timer);
  }

  /** 启动时按 host 轻度错峰登录，避免同服瞬间大量登录。 */
  startAll(): void {
    const perHostCount: Record<string, number> = {};
    for (const cfg of this.configs) {
      if (cfg.settings?.autoStart === false) continue;
      const n = perHostCount[cfg.host] ?? 0;
      perHostCount[cfg.host] = n + 1;
      this.scheduleStart(cfg, n * 1500);
    }
  }
}

export const botManager = new BotManager();
export type { BotManager };
