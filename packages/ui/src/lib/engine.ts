import { io, type Socket } from "socket.io-client";
import {
  ServerEvents,
  ClientCommands,
  type HandshakeAuth,
  type CommandAck,
  type BotConfigInput,
  type BotSummary,
  type BotStatus,
  type LogLine,
  type ScriptSummary,
  type BotScript,
  type ScriptStep,
  type ScriptRunSnapshot,
  type ScriptValidateResult,
  type InventoryItem,
  type Observation,
  type WindowState,
  type MonitorRule,
  type MonitorStat,
  type RulePack,
  type RulePackSummary,
  type DataBundle,
  type BotSessionHistory,
} from "@mcbot/protocol";
import { useStore } from "@/store/useStore";
import { decideHealAction } from "./connectHeal";

let socket: Socket | null = null;
const LS_KEY = "mcbot.connection";

// 日志高频批处理缓冲：刷屏服每秒数十条 BOT_LOG 时合并为单次 Zustand 更新与单次 React 渲染；
// 页面切后台/最小化到托盘时拉长至 1s 刷一次，省后台 WebView CPU，同时系统通知仍即时触发。
let pendingLogBatch: Array<{ id: string; line: LogLine }> = [];
let logFlushTimer: ReturnType<typeof setTimeout> | null = null;
function flushPendingLogs(): void {
  if (logFlushTimer !== null) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if (pendingLogBatch.length === 0) return;
  const batch = pendingLogBatch;
  pendingLogBatch = [];
  useStore.getState().appendLogsBatch(batch);
}
function enqueueLogLine(id: string, line: LogLine): void {
  pendingLogBatch.push({ id, line });
  // 单批超过 200 条直接落库，避免极端日志风暴下队列积压
  if (pendingLogBatch.length >= 200) {
    flushPendingLogs();
    return;
  }
  if (logFlushTimer === null) {
    const hidden = typeof document !== "undefined" && document.hidden;
    logFlushTimer = setTimeout(flushPendingLogs, hidden ? 1000 : 80);
  }
}
function clearPendingLogs(): void {
  if (logFlushTimer !== null) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  pendingLogBatch = [];
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && pendingLogBatch.length > 0) flushPendingLogs();
  });
}

function now(): string {
  return new Date().toLocaleTimeString();
}

export function loadSaved(): { url: string; token: string } | null {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (obj?.url && obj?.token) return obj;
  } catch {
    /* ignore */
  }
  return null;
}

function saveConn(url: string, token: string): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify({ url, token }));
  } catch {
    /* ignore */
  }
}

export function forgetConn(): void {
  try {
    localStorage.removeItem(LS_KEY);
  } catch {
    /* ignore */
  }
}

/** 拉取引擎连接信息（地址/连接串/二维码），用于「扫码连接其他设备」。 */
export async function fetchConnectionInfo(): Promise<{
  addresses: string[];
  port: number;
  connectionString: string;
  qrcodeDataUrl?: string;
} | null> {
  const { url, token } = useStore.getState().conn;
  if (!url || !token) return null;
  try {
    const r = await fetch(`${url}/api/connection-info`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

// ===== Webhook 挂机通知（引擎侧推送到钉钉/飞书/企业微信/Discord/Server酱/Bark）=====
export interface NotifyConfig {
  enabled: boolean;
  url: string;
  preset: "generic" | "dingtalk" | "feishu" | "wecom" | "discord" | "serverchan" | "bark";
  events: { death: boolean; kick: boolean; offline: boolean; online: boolean; watch: boolean };
  cooldownSec: number;
}

async function engineApi<T>(path: string, init?: RequestInit): Promise<T | null> {
  const { url, token } = useStore.getState().conn;
  if (!url || !token) return null;
  try {
    const r = await fetch(url + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

/** 读通知配置；旧引擎（无此接口）返回 null，设置页据此提示升级引擎 */
export function fetchNotifyConfig(): Promise<NotifyConfig | null> {
  return engineApi<NotifyConfig>("/api/notify/config");
}
export function fetchBotSessions(botId: string): Promise<BotSessionHistory | null> {
  return engineApi<BotSessionHistory>(`/api/bots/${encodeURIComponent(botId)}/sessions`);
}
export async function clearBotSessions(botId: string): Promise<boolean> {
  const res = await engineApi<{ ok?: boolean }>(`/api/bots/${encodeURIComponent(botId)}/sessions`, {
    method: "DELETE",
  });
  return !!res?.ok;
}
export function saveNotifyConfig(cfg: Partial<NotifyConfig>): Promise<NotifyConfig | null> {
  return engineApi<NotifyConfig>("/api/notify/config", { method: "POST", body: JSON.stringify(cfg) });
}
/** 用已保存的配置发一条测试消息，返回渠道侧成败与原因 */
export async function testNotify(): Promise<{ ok: boolean; error?: string }> {
  const { url, token } = useStore.getState().conn;
  if (!url || !token) return { ok: false, error: "未连接到引擎" };
  try {
    const r = await fetch(`${url}/api/notify/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body?.ok) return { ok: true };
    return { ok: false, error: body?.error || `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e) };
  }
}

/** 解析连接串 mcbot://host:port?token=xxx 或 mcbot+https://... → { url, token } */
export function parseConnectionString(input: string): { url: string; token: string } | null {
  const s = input.trim();
  const m = s.match(/^mcbot(\+https)?:\/\/([^/?#]+)(\/[^?#]*)?(?:\?token=(.+))?$/i);
  if (m) {
    const proto = m[1] ? "https" : "http";
    const host = m[2];
    const path = (m[3] ?? "").replace(/\/+$/, "");
    // 截断/损坏的连接串（如 token 以裸 % 结尾）会让 decodeURIComponent 抛 URIError，
    // 调用方（连接页/设置页）没包 try——按钮静默失效。解码失败按「格式不对」走常规提示。
    try {
      const token = decodeURIComponent(m[4] ?? "");
      return { url: `${proto}://${host}${path}`, token };
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeUrl(addr: string): string {
  let a = addr.trim();
  if (!/^https?:\/\//i.test(a)) a = `http://${a}`;
  return a.replace(/\/+$/, "");
}

// 连接世代(UICORE-2)：每次 disconnect() +1。tryTauriAutoConnect 在 ~20s 轮询前后比对，
// 若期间用户手动断开/切走，则放弃这次自动连接，避免复活已被拆除的连接。
let connectEpoch = 0;

/**
 * 桌面内置版：在 Tauri 桌面壳内向 Rust 取引擎地址+令牌，等引擎就绪后自动连接。
 * 返回 true 表示处于「桌面壳托管」流程（调用方不再回退到保存的远程连接）；
 * 非桌面 Tauri 环境（网页/移动浏览器/Android 壳）或命令缺失时返回 false。
 */
export async function tryTauriAutoConnect(): Promise<boolean> {
  if (!isTauri()) return false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const invoke = (globalThis as any)?.__TAURI__?.core?.invoke;
  if (typeof invoke !== "function") return false;
  type EngineInfoResp = { mode?: string; url?: string; token?: string; error?: string | null };
  let info: EngineInfoResp | undefined;
  try {
    info = (await invoke("engine_info")) as EngineInfoResp;
  } catch {
    return false; // 无桌面壳命令（如 Android 壳）→ 交回退处理
  }
  const isRemote = info?.mode === "remote";
  if (info?.error) {
    useStore.getState().setConn({ status: "error", error: info.error });
    useStore.getState().pushToast(info.error, "error");
    return true;
  }
  if (!info?.url || (!isRemote && !info?.token)) return false;
  const myEpoch = connectEpoch; // UICORE-2：记录世代，轮询期间被 disconnect 打断则放弃
  useStore.getState().setConn({ status: "connecting", error: undefined });
  // 内置引擎刚启动需 1~3s，轮询 /health 最多等 ~20s；远程引擎最多等 ~8s，避免错地址傻等 20s
  const maxAttempts = isRemote ? 16 : 40;
  let ready = false;
  let earlyError: string | null = null;
  for (let i = 0; i < maxAttempts; i++) {
    if (connectEpoch !== myEpoch) return false; // 期间用户手动断开/切走 → 不再连
    try {
      const r = await fetch(`${info.url}/health`, { cache: "no-store" });
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* 还没起来，继续等 */
    }
    // 内置模式每秒复查一次子进程状态：若已提前崩溃则立刻报错退出等待，不用干等 20s
    if (!isRemote && i > 0 && i % 2 === 1) {
      try {
        const latest = (await invoke("engine_info")) as EngineInfoResp;
        if (latest?.error) {
          earlyError = latest.error;
          break;
        }
      } catch {
        /* ignore */
      }
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  if (connectEpoch !== myEpoch) return false; // 最终连接前再确认一次
  if (!ready) {
    const msg =
      earlyError ||
      (isRemote
        ? `无法连接到远程引擎（${info.url}），请检查地址或切回内置引擎`
        : "内置引擎未能启动，请检查安装/数据目录 engine.log 或手动连接");
    useStore.getState().setConn({ status: "error", error: msg });
    useStore.getState().pushToast(msg, "error");
    return true;
  }
  connect(info.url, info.token ?? "", { localEmbedded: !isRemote });
  return true;
}

// ===== Tauri 桥（桌面内置/远程引擎来源切换）=====
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function tauriInvoke(): ((cmd: string, args?: any) => Promise<any>) | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inv = (globalThis as any)?.__TAURI__?.core?.invoke;
  return typeof inv === "function" ? inv : null;
}

/** 是否运行在 Tauri 桌面壳内（排除 Android/iOS 移动壳——移动壳无内置引擎/窗口控制/自动更新命令） */
export function isTauri(): boolean {
  if (tauriInvoke() === null) return false;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return !/Android|iPhone|iPad|iPod/i.test(ua);
}

// ===== 桌面系统通知（关键事件兜底）=====
// 窗口收进托盘（document.hidden）后，bot 死亡/被踢/致命错误在 UI 里弹 toast 用户也看不见——
// 经 Rust notify_user 命令发 Windows 系统通知。同键 60s 冷却防重连风暴刷屏。
const lastNotifyAt: Record<string, number> = {};
function notifyDesktop(key: string, title: string, body: string): void {
  const inv = tauriInvoke();
  if (!inv) return; // 非桌面壳：浏览器场景不打系统通知
  if (typeof document !== "undefined" && !document.hidden) return; // 窗口可见：UI 内反馈已足够
  const nowMs = Date.now();
  if (nowMs - (lastNotifyAt[key] ?? 0) < 60000) return;
  lastNotifyAt[key] = nowMs;
  const keys = Object.keys(lastNotifyAt);
  if (keys.length > 256) {
    for (const k of keys) if (nowMs - lastNotifyAt[k] > 300000) delete lastNotifyAt[k];
  }
  inv("notify_user", { title, body }).catch(() => {
    /* 旧壳无此命令：静默忽略 */
  });
}
function botName(id: string): string {
  const b = useStore.getState().bots.find((x) => x.id === id);
  return b ? `${b.username}@${b.host}` : "机器人";
}

/** 读引擎来源配置（内置/远程）；非 Tauri 返回 null */
export async function getEngineConfig(): Promise<{ mode: string; url: string; token: string } | null> {
  const inv = tauriInvoke();
  if (!inv) return null;
  try {
    return (await inv("get_engine_config")) as { mode: string; url: string; token: string };
  } catch {
    return null;
  }
}

/** 写引擎来源配置（重启后生效） */
export async function setEngineConfig(mode: string, url: string, token: string): Promise<boolean> {
  const inv = tauriInvoke();
  if (!inv) return false;
  try {
    await inv("set_engine_config", { mode, url, token });
    return true;
  } catch {
    return false;
  }
}

/** 停止内置引擎并等待其释放文件锁（Windows 更新安装前调用） */
export async function stopEngine(): Promise<void> {
  if (!isTauri()) return;
  const inv = tauriInvoke();
  if (!inv) return;
  try {
    await inv("stop_engine");
  } catch {
    /* 旧壳无此命令：忽略 */
  }
}

/** 重启桌面应用（切换引擎来源或更新后生效） */
export async function restartApp(): Promise<void> {
  if (!isTauri()) return;
  const inv = tauriInvoke();
  if (!inv) return;
  try {
    await inv("restart_app");
  } catch {
    /* ignore */
  }
}

// ===== 连接自愈与看门狗（后台冻结恢复 / 回环瞬断不回退连接页）=====
const HEAL_PROBE_TIMEOUT_MS = 2500;
const HEAL_WAIT_ONLINE_MS = 2500;
const HEAL_RETRY_INTERVAL_MS = 8000;
const HEAL_MAX_MISSES = 5;

let userClosed = true;
let everConnected = false;
let healInFlight = false;
let healMissStreak = 0;
let healWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let resumeRecheckTimer: ReturnType<typeof setTimeout> | null = null;

function clearResumeRecheck(): void {
  if (resumeRecheckTimer !== null) {
    clearTimeout(resumeRecheckTimer);
    resumeRecheckTimer = null;
  }
}

function scheduleResumeRecheck(source: "visible" | "app-resume"): void {
  clearResumeRecheck();
  // Android pauseTimers() 恢复后，部分僵尸 socket 会在 200ms~1200ms 后才触发 disconnect；
  // 1.5s 复查可立即命中自愈，不必干等 8s 看门狗周期。
  resumeRecheckTimer = setTimeout(() => {
    resumeRecheckTimer = null;
    if (userClosed) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const st = useStore.getState().conn;
    if (st.status === "online" && socket?.connected) return;
    void healConnection(source).finally(ensureWatchdog);
  }, 1500);
}

async function probeEngineHealth(url: string): Promise<boolean> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), HEAL_PROBE_TIMEOUT_MS);
  try {
    const r = await fetch(`${url}/health`, { cache: "no-store", signal: ctrl?.signal });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function waitOnline(ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (userClosed) return false;
    if (socket?.connected) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !!socket?.connected && !userClosed;
}

function stopWatchdog(): void {
  if (healWatchdogTimer !== null) {
    clearInterval(healWatchdogTimer);
    healWatchdogTimer = null;
  }
}

function ensureWatchdog(): void {
  if (userClosed) {
    stopWatchdog();
    return;
  }
  const st = useStore.getState().conn;
  if (st.status === "online" && socket?.connected) {
    stopWatchdog();
    return;
  }
  if (healMissStreak >= HEAL_MAX_MISSES) {
    stopWatchdog();
    return;
  }
  if (healWatchdogTimer !== null) return;
  healWatchdogTimer = setInterval(() => {
    if (userClosed || healMissStreak >= HEAL_MAX_MISSES) {
      stopWatchdog();
      return;
    }
    if (typeof document !== "undefined" && document.hidden) return;
    const cur = useStore.getState().conn;
    if (cur.status === "online" && socket?.connected) {
      stopWatchdog();
      return;
    }
    void healConnection("watchdog");
  }, HEAL_RETRY_INTERVAL_MS);
}

async function healConnection(source: "watchdog" | "visible" | "app-resume"): Promise<void> {
  if (source !== "watchdog") healMissStreak = 0;
  if (healInFlight || userClosed) return;
  if (source === "watchdog" && typeof document !== "undefined" && document.hidden) return;

  const myEpoch = connectEpoch;
  const st = useStore.getState().conn;
  const target = st.url || loadSaved()?.url || "";
  if (!target) return;
  const token = st.url ? st.token : (loadSaved()?.token ?? "");

  if (st.status === "online" && socket?.connected) {
    stopWatchdog();
    return;
  }

  healInFlight = true;
  try {
    const healthy = await probeEngineHealth(target);
    if (userClosed || connectEpoch !== myEpoch) return;

    const cur = useStore.getState().conn;
    const action = decideHealAction({
      userClosed,
      status: cur.status,
      engineHealthy: healthy,
      socketExists: socket !== null,
      socketConnected: socket?.connected === true,
      socketActive: socket?.active === true,
    });

    if (action === "none") {
      healMissStreak = 0;
      stopWatchdog();
      return;
    }
    if (action === "wait") {
      healMissStreak++;
      if (healMissStreak >= HEAL_MAX_MISSES) stopWatchdog();
      return;
    }
    if (action === "sync") {
      everConnected = true;
      healMissStreak = 0;
      stopWatchdog();
      useStore.getState().setConn({ status: "online", error: undefined });
      return;
    }
    if (action === "kick") {
      if (socket) {
        socket.connect();
        if (await waitOnline(HEAL_WAIT_ONLINE_MS)) {
          healMissStreak = 0;
          stopWatchdog();
          return;
        }
      }
      if (userClosed || connectEpoch !== myEpoch) return;
      if (!healthy) {
        healMissStreak++;
        if (healMissStreak >= HEAL_MAX_MISSES) stopWatchdog();
        return;
      }
    }

    // "rebuild" 或引擎健康但 kick 未恢复：无损重建连接（保留日志与机器人列表）；累计上限防 /socket.io/ 被反代拦截时死循环
    healMissStreak++;
    const exhausted = healMissStreak >= HEAL_MAX_MISSES;
    connect(target, token, { preserveSession: true });
    if (exhausted) stopWatchdog();
  } finally {
    healInFlight = false;
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || userClosed) return;
    scheduleResumeRecheck("visible");
    const st = useStore.getState().conn;
    if (st.status === "online" && socket?.connected) return;
    void healConnection("visible").finally(ensureWatchdog);
  });
}

if (typeof window !== "undefined") {
  // Android 壳在 onStart（WebView resumeTimers）后注入：覆盖 Page Visibility 未触发的场景
  window.addEventListener("stevedeck:resume", () => {
    if (userClosed) return;
    scheduleResumeRecheck("app-resume");
    void healConnection("app-resume").finally(ensureWatchdog);
  });
}

function teardownSocket(preserveSession: boolean): void {
  connectEpoch++; // UICORE-2：打断在途的自动连接
  clearPendingLogs();
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
  // UICORE-8：显式断开/切换引擎即清 per-bot 映射，防新引擎 id 偶同导致串显旧引擎数据。
  // 自愈无损重建时 preserveSession=true，不丢失当前日志与机器人列表。
  if (!preserveSession) {
    useStore.getState().resetSession();
  }
}

export function connect(
  url: string,
  token: string,
  opts?: { preserveSession?: boolean; localEmbedded?: boolean },
): void {
  const preserve = !!opts?.preserveSession;
  teardownSocket(preserve);
  userClosed = false;
  if (!preserve) {
    healMissStreak = 0;
    everConnected = false;
  }

  const nextLocalEmbedded =
    opts?.localEmbedded !== undefined
      ? opts.localEmbedded
      : preserve
        ? useStore.getState().conn.localEmbedded
        : false;
  const setConn = useStore.getState().setConn;
  setConn({ status: "connecting", url, token, error: undefined, localEmbedded: nextLocalEmbedded });

  socket = io(url, {
    auth: { token } as HandshakeAuth,
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 8000,
    timeout: 8000,
    // polling 先行 + websocket 升级（Engine.IO 标准路径）：websocket 打头时一旦 WS 层失败不会降级，
    // 开着系统代理的机器（WebView2 跟随系统代理，环回 WS 被代理截走）桌面版会卡死在
    // 「websocket error」。polling 走 XHR 与 /health 探测同通道，可用性一致；升级失败自动保持 polling。
    transports: ["polling", "websocket"],
  });

  socket.on("connect", () => {
    everConnected = true;
    healMissStreak = 0;
    stopWatchdog();
    setConn({ status: "online", error: undefined });
    saveConn(url, token);
  });
  socket.on("connect_error", (e: Error) => {
    const raw = e?.message || "连接失败";
    if (raw === "unauthorized" || raw === "too many attempts") {
      stopWatchdog();
      setConn({
        status: "error",
        error: raw === "unauthorized" ? "访问令牌不正确" : "尝试次数过多，请稍后再试",
      });
      return;
    }
    if (everConnected) {
      // 掉线重连：留在主界面继续自动重试，不把用户踢回连接页
      setConn({ status: "connecting", error: raw });
      ensureWatchdog();
      return;
    }
    setConn({ status: "error", error: raw });
    ensureWatchdog();
  });
  socket.on("disconnect", () => {
    if (useStore.getState().conn.status === "online") setConn({ status: "connecting" });
    ensureWatchdog();
  });

  socket.on(ServerEvents.ENGINE_INFO, (p: { version: string; protocolVersion: number }) =>
    setConn({ engine: p }),
  );
  socket.on(ServerEvents.BOTS_SNAPSHOT, (p: { bots: BotSummary[] }) =>
    useStore.getState().setBots(p.bots ?? []),
  );
  socket.on(ServerEvents.BOT_LOGS_HISTORY, (p: { logs?: Record<string, LogLine[]> }) => {
    flushPendingLogs();
    if (p?.logs) useStore.getState().mergeLogsHistory(p.logs);
  });
  socket.on(ServerEvents.BOT_STATUS, (p: { bot: BotStatus }) => {
    const b = p.bot;
    // 低血量告警（桌面壳收托盘时）：跌破阈值（30% 血量，至少 3 颗心）的那一帧提醒一次。
    // 边沿触发（上一帧在阈值上方才报）+ notifyDesktop 自带 60s 同键冷却，战斗抖动不会刷屏。
    if (b?.online && typeof b.health === "number" && b.health > 0) {
      const prev = useStore.getState().bots.find((x) => x.id === b.id);
      const max = b.maxHealth || 20;
      const threshold = Math.max(6, Math.round(max * 0.3));
      const wasAbove = !prev || typeof prev.health !== "number" || prev.health > threshold;
      if (b.health <= threshold && wasAbove) {
        notifyDesktop(`hp:${b.id}`, `${b.username}@${b.host}`, `血量告急：${b.health}/${max}，请查看`);
      }
    }
    useStore.getState().upsertBot(b);
  });
  socket.on(ServerEvents.BOT_DELETED, (p: { id: string }) => useStore.getState().removeBot(p.id));
  socket.on(ServerEvents.BOT_LOG, (p: { id: string; line: LogLine }) => {
    if (!p.id) return;
    enqueueLogLine(p.id, p.line);
    // 桌面壳 + 窗口收进托盘时：死亡/被踢这类关键事件发系统通知（窗口可见时 UI 内日志/toast 已足够）。
    // 首选结构化 kind（引擎 ≥0.1.4 的日志自带，文案随便改都不影响识别）；
    // 老引擎日志无 kind → 回退文案匹配（勿删：兼容旧引擎，直到不再支持时一并移除）
    const kind = p.line?.kind;
    const t = p.line?.text || "";
    if (kind === "death" || (!kind && t.includes("机器人死亡")))
      notifyDesktop(`death:${p.id}`, botName(p.id), "机器人死亡，正在自动复活");
    else if (kind === "kick" || (!kind && t.includes("被服务器踢出")))
      notifyDesktop(`kick:${p.id}`, botName(p.id), t);
  });
  socket.on(ServerEvents.BOT_ERROR, (p: { id: string; error: string; eid?: number }) => {
    if (!p.id) return;
    enqueueLogLine(p.id, {
      time: now(),
      text: p.error,
      level: "error",
      ...(typeof p.eid === "number" ? { eid: p.eid } : {}),
    });
    notifyDesktop(`err:${p.id}`, botName(p.id), p.error);
  });
  // 按实例 ID(_bid) 归档，避免同名机器人（不同服务器）串台；老引擎无 _bid 时回退用户名
  socket.on(ServerEvents.INVENTORY, (p: { user: string; _bid?: string; items: InventoryItem[] }) => {
    const key = p._bid || p.user;
    if (key) useStore.getState().setInventory(key, p.items || []);
  });
  socket.on(ServerEvents.WINDOW_OPEN, (p: { user: string; _bid?: string; window: WindowState }) => {
    const key = p._bid || p.user;
    if (key) useStore.getState().setWindow(key, p.window, "open");
  });
  socket.on(ServerEvents.WINDOW_CLOSE, (p: { user: string; _bid?: string; windowId?: number }) => {
    const key = p._bid || p.user;
    if (!key) return;
    if (p.windowId !== undefined) {
      const cur = useStore.getState().windows[key];
      if (cur && cur.id !== p.windowId) return;
    }
    useStore.getState().setWindow(key, null);
  });
  // 原地刷新：菜单点击/翻页后服务端更新了槽位但未重开窗口
  socket.on(ServerEvents.WINDOW_UPDATE, (p: { user: string; _bid?: string; window: WindowState }) => {
    const key = p._bid || p.user;
    if (key) useStore.getState().setWindow(key, p.window, "update");
  });

  // 脚本运行时反馈（进度/状态/报错/变量）——以前完全没订阅，脚本对用户是黑盒
  socket.on(
    ServerEvents.SCRIPT_STATUS,
    (p: { _bid?: string; user?: string; name?: string; status?: string; detail?: string }) => {
      const key = p._bid || p.user;
      if (!key) return;
      const patch: Record<string, unknown> = { name: p.name, status: p.status, detail: p.detail };
      // 新一轮开始：清掉上次的报错、进度与执行轨迹
      if (p.status === "running") {
        patch.error = null;
        patch.action = undefined;
        patch.path = undefined;
        patch.trace = [];
      }
      useStore.getState().mergeScriptRuntime(key, patch);
    },
  );
  socket.on(
    ServerEvents.SCRIPT_PROGRESS,
    (p: { _bid?: string; user?: string; path?: string | (string | number)[]; action?: string; loopIter?: number }) => {
      const key = p._bid || p.user;
      if (!key) return;
      const pathStr = Array.isArray(p.path) ? p.path.join("-") : String(p.path ?? "");
      const action = String(p.action ?? "");
      const st = useStore.getState();
      st.mergeScriptRuntime(key, { path: pathStr, action, loopIter: p.loopIter });
      st.appendScriptTrace(key, { path: pathStr, action, status: "ok", at: Date.now(), loopIter: p.loopIter });
    },
  );
  socket.on(
    ServerEvents.SCRIPT_ERROR,
    (p: { _bid?: string; user?: string; path?: string | (string | number)[]; action?: string; message?: string }) => {
      const key = p._bid || p.user;
      if (!key) return;
      const pathStr = Array.isArray(p.path) ? p.path.join("-") : String(p.path ?? "");
      const action = String(p.action ?? "");
      const message = p.message || "未知错误";
      const st = useStore.getState();
      st.mergeScriptRuntime(key, { error: { path: pathStr, action, message, time: now() } });
      st.appendScriptTrace(key, { path: pathStr, action, status: "error", at: Date.now(), detail: message });
      st.pushToast(`脚本错误：${message}`, "error");
    },
  );
  socket.on(ServerEvents.SCRIPT_VARS, (p: { _bid?: string; user?: string; vars?: Record<string, unknown> }) => {
    const key = p._bid || p.user;
    if (key) useStore.getState().mergeScriptRuntime(key, { vars: p.vars || {} });
  });
  // 通用消息监听统计
  socket.on(
    ServerEvents.MONITOR_STATS,
    (p: { _bid?: string; user?: string; stats?: Record<string, MonitorStat> }) => {
      const key = p._bid || p.user;
      if (key) useStore.getState().setMonitorStats(key, p.stats || {});
    },
  );

  ensureWatchdog();
}

export function disconnect(): void {
  userClosed = true;
  everConnected = false;
  healMissStreak = 0;
  clearResumeRecheck();
  stopWatchdog();
  teardownSocket(false);
  useStore.getState().setConn({ status: "disconnected" });
}

function emitAck<T = unknown>(event: string, payload: unknown, timeoutMs = 8000): Promise<CommandAck<T>> {
  return new Promise((resolve) => {
    if (!socket?.connected) {
      resolve({ ok: false, error: "未连接到引擎" });
      return;
    }
    socket
      .timeout(timeoutMs)
      .emit(event, payload, (err: unknown, res: CommandAck<T>) => {
        if (err) resolve({ ok: false, error: "请求超时" });
        else resolve(res);
      });
  });
}

export const cmd = {
  addBot: (input: BotConfigInput) => emitAck<{ id: string }>(ClientCommands.BOT_ADD, input),
  deleteBot: (id: string) => emitAck(ClientCommands.BOT_DELETE, { id }),
  updateBot: (id: string, patch: Partial<BotConfigInput>) =>
    emitAck(ClientCommands.BOT_UPDATE, { id, patch }),
  getBotConfig: (id: string) =>
    emitAck<{
      username: string;
      host: string;
      port: number;
      version: string;
      hasLoginPassword?: boolean; // 不回传明文密码（API-10）：仅告知是否已存，编辑态据此显示占位
      note?: string;
      settings: any;
    }>(ClientCommands.BOT_CONFIG, { id }),
  reconnect: (id: string) => emitAck(ClientCommands.BOT_RECONNECT, { id }),
  stop: (id: string) => emitAck(ClientCommands.BOT_STOP, { id }),
  chat: (id: string, message: string) => emitAck(ClientCommands.BOT_CHAT, { id, message }),
  toggleModule: (id: string, module: string, active: boolean, config?: Record<string, unknown>) =>
    emitAck(ClientCommands.MODULE_TOGGLE, { id, module, active, config }),
  configModule: (id: string, module: string, config: Record<string, unknown>) =>
    emitAck(ClientCommands.MODULE_CONFIG, { id, module, config }),
  exportData: () => emitAck<DataBundle>(ClientCommands.DATA_EXPORT, {}),
  importData: (bundle: unknown) =>
    emitAck<{ bots: number; scripts: number; customScripts: number }>(ClientCommands.DATA_IMPORT, { bundle }),
  moduleAction: <T = unknown>(
    id: string,
    module: string,
    action: string,
    args?: Record<string, unknown>,
    timeoutMs = 8000,
  ) => emitAck<T>(ClientCommands.MODULE_ACTION, { id, module, action, args }, timeoutMs),
  dragoncore: {
    inspect: (id: string) => emitAck<import('@mcbot/protocol').DragonCoreInspection>(ClientCommands.MODULE_ACTION,
      { id, module: 'dragoncore', action: 'inspect' }),
    config: (id: string, name: string) => emitAck<{ name: string; text: string; at: number }>(ClientCommands.MODULE_ACTION,
      { id, module: 'dragoncore', action: 'config', args: { name } }),
    configure: (id: string, enabled: boolean, keys: string[] = []) => emitAck<import('@mcbot/protocol').DragonCoreInspection>(ClientCommands.MODULE_ACTION,
      { id, module: 'dragoncore', action: 'configure', args: { enabled, keys } }),
    key: (id: string, key: string) => emitAck<{ sent: boolean; key: string; afterRevision: number }>(ClientCommands.MODULE_ACTION,
      { id, module: 'dragoncore', action: 'key', args: { key } }),
    waitGui: (id: string, name: string, afterRevision: number, timeoutMs = 4000) => emitAck<{ name: string; action: string; at: number; revision: number }>(
      ClientCommands.MODULE_ACTION, { id, module: 'dragoncore', action: 'waitGui', args: { name, afterRevision, timeoutMs } }, timeoutMs + 2000),
    open: (id: string, key: string) => emitAck(ClientCommands.MODULE_ACTION, { id, module: 'dragoncore', action: 'open', args: { key } }),
    click: (id: string, token: string, selection: { buttonId?: number; slotKey?: string; mouse?: number }) => emitAck(
      ClientCommands.MODULE_ACTION, { id, module: 'dragoncore', action: 'click', args: { token, ...selection } }),
    refresh: (id: string, token: string) => emitAck(ClientCommands.MODULE_ACTION, { id, module: 'dragoncore', action: 'refresh', args: { token } }),
  },
  script: {
    list: (id?: string) => emitAck<ScriptSummary[]>(ClientCommands.SCRIPT_LIST, { id }),
    detail: (name: string) => emitAck<BotScript | null>(ClientCommands.SCRIPT_DETAIL, { name }),
    save: (script: BotScript) => emitAck<{ warnings?: unknown[] } | undefined>(ClientCommands.SCRIPT_SAVE, { script }),
    remove: (name: string) => emitAck(ClientCommands.SCRIPT_DELETE, { name }),
    start: (id: string, name: string) => emitAck(ClientCommands.SCRIPT_START, { id, name }),
    stop: (id: string) => emitAck(ClientCommands.SCRIPT_STOP, { id }),
    toggle: (id: string, name: string, enabled: boolean) =>
      emitAck<{ name: string; enabled: boolean }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "script",
        action: "toggle",
        args: { name, enabled },
      }),
    testRun: (id: string, steps: ScriptStep[], name?: string) =>
      emitAck<{ started: boolean }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "script",
        action: "testRun",
        args: { steps, name },
      }),
    trace: (id: string) =>
      emitAck<ScriptRunSnapshot | null>(ClientCommands.MODULE_ACTION, {
        id,
        module: "script",
        action: "trace",
      }),
    validate: (id: string, script: unknown) =>
      emitAck<ScriptValidateResult>(ClientCommands.MODULE_ACTION, {
        id,
        module: "script",
        action: "validate",
        args: { script },
      }),
  },
  observe: (id: string) => emitAck<Observation>(ClientCommands.AI_OBSERVE, { id }),
  window: {
    get: (id: string) =>
      emitAck<WindowState | null>(ClientCommands.MODULE_ACTION, { id, module: "window", action: "get" }),
    click: (id: string, slot: number, button = 0, mode = 0, windowId?: number) =>
      emitAck<WindowState | null>(ClientCommands.MODULE_ACTION, {
        id,
        module: "window",
        action: "click",
        args: { slot, button, mode, windowId },
      }),
    close: (id: string, windowId?: number) =>
      emitAck(ClientCommands.MODULE_ACTION, {
        id,
        module: "window",
        action: "close",
        ...(windowId !== undefined ? { args: { windowId } } : {}),
      }),
    openAt: (id: string, x: number, y: number, z: number) =>
      // 开远处箱子要先寻路走过去（引擎侧寻路超时 15s）：默认 8s ack 会在机器人还在走时
      // 误报「请求超时」——给 30s，覆盖寻路+开箱全程
      emitAck<WindowState | null>(
        ClientCommands.MODULE_ACTION,
        { id, module: "window", action: "openAt", args: { x, y, z } },
        30000,
      ),
    explore: (id: string, item: string, clickPath?: string[]) =>
      emitAck<{ usedItem: string; trail?: { keyword: string; slot?: number; found?: boolean }[]; window: WindowState }>(
        ClientCommands.MODULE_ACTION,
        { id, module: "window", action: "explore", args: { item, clickPath } },
      ),
    menuCandidates: (id: string) =>
      emitAck<{ slot: number; id: string; name: string; count: number }[]>(ClientCommands.MODULE_ACTION, {
        id,
        module: "window",
        action: "menuCandidates",
      }),
  },
  js: {
    list: (id: string) =>
      emitAck<{ name: string; pinned: boolean; updatedAt: number | null }[]>(ClientCommands.MODULE_ACTION, {
        id,
        module: "js",
        action: "list",
      }),
    get: (id: string, name: string) =>
      emitAck<{ name: string; code: string } | null>(ClientCommands.MODULE_ACTION, {
        id,
        module: "js",
        action: "get",
        args: { name },
      }),
    save: (id: string, name: string, code: string) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "js", action: "save", args: { name, code } }),
    del: (id: string, name: string) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "js", action: "delete", args: { name } }),
    run: (id: string, name: string, code?: string) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "js", action: "run", args: { name, code } }),
    stop: (id: string) => emitAck(ClientCommands.MODULE_ACTION, { id, module: "js", action: "stop" }),
    pin: (id: string, name: string, pinned: boolean) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "js", action: "pin", args: { name, pinned } }),
  },
  viewer: {
    start: (id: string, firstPerson = false, viewDistance?: number) =>
      emitAck<{ port: number; reused?: boolean; firstPerson?: boolean; viewDistance?: number }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "viewer",
        action: "start",
        args: { firstPerson, viewDistance },
      }),
    stop: (id: string) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "viewer", action: "stop" }),
  },
  control: {
    set: (id: string, states: Partial<Record<"forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak", boolean>>) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "move", action: "control", args: states }),
    turn: (id: string, dyaw: number, dpitch = 0) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "move", action: "turn", args: { dyaw, dpitch } }),
    // 绝对水平朝向（camera-relative 操控：让史蒂夫面朝相机方向，pitch 不变）
    face: (id: string, yaw: number) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "move", action: "turn", args: { yaw } }),
    stop: (id: string) => emitAck(ClientCommands.MODULE_ACTION, { id, module: "move", action: "stop" }),
    // 模拟按键的一次性动作：攻击/使用/换手/丢弃/选快捷栏
    tap: (id: string, action: "attack" | "use" | "swap" | "drop" | "slot", slot?: number) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "move", action: "tap", args: { action, slot } }),
  },
  behavior: {
    get: (id: string) =>
      emitAck<{
        allowDig: boolean;
        respawnCommand: string;
        returnOnDeath: boolean;
        antiAfk: boolean;
        rejoinCommand: string;
      }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "behavior",
        action: "get",
      }),
    setDig: (id: string, allow: boolean) =>
      emitAck<{ allowDig: boolean }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "behavior",
        action: "setDig",
        args: { allow },
      }),
    setRespawnCmd: (id: string, command: string) =>
      emitAck<{ respawnCommand: string }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "behavior",
        action: "setRespawnCmd",
        args: { command },
      }),
    setReturnOnDeath: (id: string, on: boolean) =>
      emitAck<{ returnOnDeath: boolean }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "behavior",
        action: "setReturnOnDeath",
        args: { on },
      }),
    setAntiAfk: (id: string, on: boolean) =>
      emitAck<{ antiAfk: boolean }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "behavior",
        action: "setAntiAfk",
        args: { on },
      }),
    setRejoinCmd: (id: string, command: string) =>
      emitAck<{ rejoinCommand: string }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "behavior",
        action: "setRejoinCmd",
        args: { command },
      }),
  },
  monitor: {
    get: (id: string) =>
      emitAck<{ rules: MonitorRule[]; stats: Record<string, MonitorStat> }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "monitor",
        action: "get",
      }),
    setRules: (id: string, rules: MonitorRule[]) =>
      emitAck<{ rules: MonitorRule[]; stats: Record<string, MonitorStat> }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "monitor",
        action: "setRules",
        args: { rules },
      }),
    reset: (id: string) =>
      emitAck(ClientCommands.MODULE_ACTION, { id, module: "monitor", action: "reset" }),
    test: (id: string, pattern: string, valueGroup: number, numberMode: boolean, sample: string) =>
      emitAck<{ ok: boolean; matched?: boolean; group?: string | null; value?: number | null; error?: string }>(
        ClientCommands.MODULE_ACTION,
        { id, module: "monitor", action: "test", args: { pattern, valueGroup, numberMode, sample } },
      ),
  },
  rulePack: {
    list: (id?: string) =>
      emitAck<{ packs: RulePackSummary[]; activeIds: string[] }>(ClientCommands.MODULE_ACTION, {
        id: id || "",
        module: "rulepack",
        action: "list",
      }),
    active: (id: string) =>
      emitAck<{ packs: RulePack[] }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "rulepack",
        action: "active",
      }),
    get: (packId: string) =>
      emitAck<RulePack>(ClientCommands.MODULE_ACTION, {
        id: "",
        module: "rulepack",
        action: "get",
        args: { packId },
      }),
    save: (pack: unknown) =>
      emitAck<RulePackSummary>(ClientCommands.MODULE_ACTION, {
        id: "",
        module: "rulepack",
        action: "save",
        args: { pack },
      }),
    del: (packId: string) =>
      emitAck<{ deleted: boolean }>(ClientCommands.MODULE_ACTION, {
        id: "",
        module: "rulepack",
        action: "delete",
        args: { packId },
      }),
    reload: (id?: string) =>
      emitAck<{ packs: RulePackSummary[]; activeIds: string[] }>(ClientCommands.MODULE_ACTION, {
        id: id || "",
        module: "rulepack",
        action: "reload",
      }),
    bind: (id: string, packId: string, mode: "enable" | "disable" | "auto") =>
      emitAck<{ activeIds: string[] }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "rulepack",
        action: "bind",
        args: { packId, mode },
      }),
    copyScripts: (packId: string, overwrite = false) =>
      emitAck<{ copied: number; total: number }>(ClientCommands.MODULE_ACTION, {
        id: "",
        module: "rulepack",
        action: "copyScripts",
        args: { packId, overwrite },
      }),
    runAction: (id: string, packId: string, actionId: string) =>
      emitAck<{ ok: boolean; label: string }>(ClientCommands.MODULE_ACTION, {
        id,
        module: "rulepack",
        action: "runAction",
        args: { packId, actionId },
      }),
  },
};
