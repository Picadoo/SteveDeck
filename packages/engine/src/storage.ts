import * as fs from "fs";
import { dataPath } from "./config/paths";
import { enqueueSnapshot, supersedeSnapshots } from "./utils/snapshotWriter";
export { drainSnapshots } from "./utils/snapshotWriter";
import type { BotConfig, LogLine } from "@mcbot/protocol";
import type { DailyOnlineData } from "./utils/dailyOnline";
import type { PersistedSessionLogs } from "./utils/sessionLog";

/**
 * 读 JSON，区分「文件不存在」与「文件损坏」：
 * - 不存在 → 返回 fallback（正常情况）。
 * - 存在但解析失败 → **不静默吞**：把损坏文件改名留档(.corrupt-<时间戳>)、报错，再返回 fallback。
 *   避免后续保存把可恢复的数据覆盖成空（旧实现 catch 直接 return []/{}，是数据丢失隐患）。
 */
function readJson<T>(file: string, fallback: T, onFailure?: () => void): T {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    onFailure?.();
    console.error(`[storage] 读取失败 ${file}:`, e);
    return fallback;
  }
  if (!text.trim()) {
    onFailure?.();
    return fallback;
  }
  try {
    // 剥 UTF-8 BOM：Windows 记事本编辑过的文件带 U+FEFF，JSON.parse 不容忍——
    // 不剥会把整个文件误判损坏归档、以空数据运行（下次保存即覆盖为空）。
    return JSON.parse(text.replace(/^\uFEFF/, "")) as T;
  } catch (e) {
    onFailure?.();
    const corrupt = `${file}.corrupt-${Date.now()}`;
    try {
      fs.copyFileSync(file, corrupt);
    } catch {
      /* 留档失败也不阻断启动 */
    }
    console.error(`[storage] ${file} 解析失败，已留档到 ${corrupt}。请人工恢复后再写入。`, e);
    return fallback;
  }
}

// Windows NTFS 下杀毒/索引可能在 writeFileSync 与 renameSync 之间短暂锁文件，做毫秒级同步退避避免误失败
const SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function replaceSync(tmp: string, file: string): void {
  const delays = [20, 50, 100];
  for (let index = 0; ; index++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "EPERM" && code !== "EBUSY") || index >= delays.length) throw error;
      if (SLEEP_BUF) {
        try { Atomics.wait(SLEEP_BUF, 0, 0, delays[index]); } catch {}
      }
    }
  }
}

/**
 * 原子写盘（临时文件 + rename）+ 滚动备份：
 * 覆盖前，把现有文件复制为 .bak —— **但仅当现有文件是有效 JSON 时**，
 * 否则会用损坏内容把上一份好备份覆盖掉。这样即便主文件被写空/写坏，.bak 仍保留上一份好数据。
 * 所有持久化文件默认 0o600（bots.json 含明文登录密码），减少同机多用户泄漏面。
 */
function writeJsonAtomic(file: string, data: unknown, backup = true): void {
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, backup ? 2 : 0), { mode: 0o600 });
    supersedeSnapshots(file);
    if (backup && fs.existsSync(file)) {
      try {
        JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
        fs.copyFileSync(file, `${file}.bak`);
        fs.chmodSync(`${file}.bak`, 0o600);
      } catch {}
    }
    replaceSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function botsFile(): string {
  return dataPath("bots.json");
}

/** 读取机器人配置列表（无数据库，纯 JSON）。 */
export function loadBots(): BotConfig[] {
  return readJson<BotConfig[]>(botsFile(), []);
}

/** 原子写盘 + 备份。 */
export function saveBots(bots: BotConfig[]): void {
  writeJsonAtomic(botsFile(), bots);
}

// ==================== 脚本库（全局，单主人） ====================
function scriptsFile(): string {
  return dataPath("scripts.json");
}

export function loadScripts(): Record<string, unknown> {
  return readJson<Record<string, unknown>>(scriptsFile(), {});
}

export function saveScripts(scripts: Record<string, unknown>): void {
  writeJsonAtomic(scriptsFile(), scripts);
}

// ==================== 自定义 JS 脚本库（全局，单主人） ====================
function customScriptsFile(): string {
  return dataPath("custom_scripts.json");
}

export function loadCustomScripts(): Record<string, unknown> {
  return readJson<Record<string, unknown>>(customScriptsFile(), {});
}

export function saveCustomScripts(scripts: Record<string, unknown>): void {
  writeJsonAtomic(customScriptsFile(), scripts);
}

// ==================== 每日在线累计（东八区 UTC+8 翻日） ====================
function dailyOnlineFile(): string {
  return dataPath("daily_online.json");
}

export function loadDailyOnline(): DailyOnlineData | null {
  return readJson<DailyOnlineData | null>(dailyOnlineFile(), null);
}

export function saveDailyOnline(data: DailyOnlineData): void {
  writeJsonAtomic(dailyOnlineFile(), data);
}

// ==================== 后台机器人历史日志（跨重连/无前端连接/重启恢复可见） ====================
export interface PersistedBotLogs {
  nextEid: number;
  bots: Record<string, LogLine[]>;
}

function botLogsFile(): string {
  return dataPath("bot_logs.json");
}

export function loadBotLogs(): PersistedBotLogs | null {
  return readJson<PersistedBotLogs | null>(botLogsFile(), null);
}

function writeJsonCompact(file: string, data: unknown): boolean {
  try {
    writeJsonAtomic(file, data, false);
    return true;
  } catch (e: any) {
    console.error(`[storage] 写入失败 ${file}:`, e?.message ?? e);
    return false;
  }
}

export function saveBotLogs(data: PersistedBotLogs): boolean {
  return writeJsonCompact(botLogsFile(), data);
}

// ==================== 上下线会话历史（跨重连/重启持久化） ====================
function sessionLogsFile(): string {
  return dataPath("session_logs.json");
}

export function loadSessionLogs(): PersistedSessionLogs | null {
  return readJson<PersistedSessionLogs | null>(sessionLogsFile(), null);
}

export function saveSessionLogs(data: PersistedSessionLogs): boolean {
  return writeJsonCompact(sessionLogsFile(), data);
}

// ==================== 规则包与持久化监听统计 ====================
function rulePacksFile(): string {
  return dataPath("rule_packs.json");
}

export function loadRulePacks(onFailure?: () => void): Record<string, unknown> {
  return readJson<Record<string, unknown>>(rulePacksFile(), {}, onFailure);
}

export function saveRulePacks(packs: Record<string, unknown>): void {
  writeJsonAtomic(rulePacksFile(), packs);
}

function rulePackStatsFile(botId: string): string {
  const safeId = String(botId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return dataPath(`rulepack-stats-${safeId}.json`);
}

export function loadRulePackStats(botId: string): Record<string, unknown> | null {
  return readJson<Record<string, unknown> | null>(rulePackStatsFile(botId), null);
}

export function saveRulePackStats(botId: string, data: Record<string, unknown>): boolean {
  return writeJsonCompact(rulePackStatsFile(botId), data);
}

function queueJson<Data>(
  file: () => string,
  data: Data,
  backup = false,
  encode?: (snapshot: Data) => string,
): Promise<boolean> {
  try {
    return enqueueSnapshot(file(), data, backup, encode);
  } catch (error) {
    console.error("[storage] 数据目录不可用", error);
    return Promise.resolve(false);
  }
}

export function queueRulePackStats(botId: string, data: Record<string, unknown>): Promise<boolean> {
  return queueJson(() => rulePackStatsFile(botId), data);
}

export function queueObservation(file: string, data: unknown): Promise<boolean> {
  return enqueueSnapshot(file, data);
}

export function queueDailyOnline(data: DailyOnlineData): Promise<boolean> {
  return queueJson(dailyOnlineFile, data, true);
}

export function queueSessionLogs(data: PersistedSessionLogs): Promise<boolean> {
  return queueJson(sessionLogsFile, data);
}

const encodedLogs = new WeakMap<LogLine, string>();
const maxCachedLine = process.env.MCBOT_LOW_MEMORY === "1" ? 256 : 512;

function encodeBotLogs(data: PersistedBotLogs): string {
  if (!Number.isSafeInteger(data?.nextEid) || !data.bots || typeof data.bots !== "object" ||
      Array.isArray(data.bots) || Object.keys(data).length !== 2) return JSON.stringify(data);
  const { nextEid, bots } = data;
  const parts = [`{"nextEid":${JSON.stringify(nextEid)},"bots":{`];
  for (const id of Object.keys(bots)) {
    const lines = bots[id];
    if (!Array.isArray(lines)) return JSON.stringify(data);
    if (parts.length > 1) parts.push(",");
    parts.push(JSON.stringify(id), ":[");
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      let text = encodedLogs.get(line);
      if (text === undefined) {
        text = JSON.stringify(line) ?? "null";
        if (text.length <= maxCachedLine && line && typeof line === "object" && !line.segments &&
            typeof line.text === "string" && typeof line.kind !== "object" && Object.isFrozen(line)) {
          encodedLogs.set(line, text);
        }
      }
      if (index) parts.push(",");
      parts.push(text);
    }
    parts.push("]");
  }
  parts.push("}}");
  return parts.join("");
}

export function queueBotLogs(data: PersistedBotLogs): Promise<boolean> {
  return queueJson(botLogsFile, data, false, encodeBotLogs);
}
