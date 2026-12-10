import { randomUUID } from "crypto";
import type { BotSessionEndReason, BotSessionRecord } from "@mcbot/protocol";

export const MAX_SESSIONS_PER_BOT = 100;

export interface PersistedSessionLogs {
  updatedAt: number;
  bots: Record<string, BotSessionRecord[]>;
}

const VALID_REASONS = new Set<BotSessionEndReason>([
  "disconnect",
  "kick",
  "stop",
  "timeout",
  "restart",
  "error",
]);

function normalizeReason(v: unknown, fallback: BotSessionEndReason): BotSessionEndReason {
  return typeof v === "string" && VALID_REASONS.has(v as BotSessionEndReason)
    ? (v as BotSessionEndReason)
    : fallback;
}

function cloneRecord(r: BotSessionRecord, now?: number): BotSessionRecord {
  const out: BotSessionRecord = {
    id: r.id,
    onlineAt: r.onlineAt,
    offlineAt: r.offlineAt,
    durationSec:
      r.offlineAt === null && now !== undefined
        ? Math.max(0, Math.floor((now - r.onlineAt) / 1000))
        : r.durationSec,
    reason: r.reason ?? null,
    detail: r.detail ?? null,
  };
  if (r.host) out.host = r.host;
  return out;
}

/**
 * 统计并持久化每个机器人的上下线会话流水（最新在前，单账号上限 100 条）。
 * 启动加载若遇到未闭合记录，说明上次引擎异常退出/重启，会自动按上次快照时间补齐下线记录。
 */
export class SessionLogTracker {
  private readonly nowFn: () => number;
  private sessions = new Map<string, BotSessionRecord[]>();
  private dirty = false;

  constructor(opts?: { now?: () => number; initial?: PersistedSessionLogs | null }) {
    this.nowFn = opts?.now ?? Date.now;
    const initial = opts?.initial;
    const updatedAt =
      typeof initial?.updatedAt === "number" && Number.isFinite(initial.updatedAt) && initial.updatedAt > 0
        ? initial.updatedAt
        : this.nowFn();

    if (initial?.bots && typeof initial.bots === "object") {
      for (const [botId, rawList] of Object.entries(initial.bots)) {
        if (!Array.isArray(rawList) || rawList.length === 0) continue;
        const cleaned: BotSessionRecord[] = [];
        for (const raw of rawList) {
          if (!raw || typeof raw !== "object") continue;
          const onlineAt = (raw as Partial<BotSessionRecord>).onlineAt;
          if (typeof onlineAt !== "number" || !Number.isFinite(onlineAt) || onlineAt <= 0) continue;

          const id =
            typeof raw.id === "string" && raw.id ? raw.id : randomUUID();
          const host = typeof raw.host === "string" && raw.host ? raw.host : undefined;
          const detail =
            typeof raw.detail === "string" && raw.detail ? raw.detail.slice(0, 200) : null;

          if (raw.offlineAt === null || raw.offlineAt === undefined) {
            const offlineAt = Math.max(onlineAt, updatedAt);
            const rec: BotSessionRecord = {
              id,
              onlineAt,
              offlineAt,
              durationSec: Math.max(0, Math.floor((offlineAt - onlineAt) / 1000)),
              reason: "restart",
              detail: "引擎异常中断",
            };
            if (host) rec.host = host;
            cleaned.push(rec);
            this.dirty = true;
          } else if (typeof raw.offlineAt === "number" && Number.isFinite(raw.offlineAt)) {
            const offlineAt = Math.max(onlineAt, raw.offlineAt);
            const durationSec =
              typeof raw.durationSec === "number" && Number.isFinite(raw.durationSec)
                ? Math.max(0, Math.floor(raw.durationSec))
                : Math.max(0, Math.floor((offlineAt - onlineAt) / 1000));
            const rec: BotSessionRecord = {
              id,
              onlineAt,
              offlineAt,
              durationSec,
              reason: normalizeReason(raw.reason, "disconnect"),
              detail,
            };
            if (host) rec.host = host;
            cleaned.push(rec);
          }
          if (cleaned.length >= MAX_SESSIONS_PER_BOT) break;
        }
        if (cleaned.length > 0) {
          this.sessions.set(botId, cleaned);
        }
      }
    }
  }

  recordOnline(botId: string, at = this.nowFn(), host?: string): BotSessionRecord {
    const list = this.sessions.get(botId) ?? [];
    for (const r of list) {
      if (r.offlineAt === null) {
        const closedAt = Math.max(r.onlineAt, at);
        r.offlineAt = closedAt;
        r.durationSec = Math.max(0, Math.floor((closedAt - r.onlineAt) / 1000));
        r.reason = "disconnect";
        r.detail = "重新建立连接";
      }
    }
    const rec: BotSessionRecord = {
      id: randomUUID(),
      onlineAt: at,
      offlineAt: null,
      durationSec: null,
      reason: null,
      detail: null,
    };
    if (host) rec.host = host;
    list.unshift(rec);
    if (list.length > MAX_SESSIONS_PER_BOT) {
      list.length = MAX_SESSIONS_PER_BOT;
    }
    this.sessions.set(botId, list);
    this.dirty = true;
    return cloneRecord(rec);
  }

  recordOffline(
    botId: string,
    at = this.nowFn(),
    reason: BotSessionEndReason = "disconnect",
    detail: string | null = null,
  ): boolean {
    const list = this.sessions.get(botId);
    if (!list) return false;
    const open = list.find((r) => r.offlineAt === null);
    if (!open) return false;

    const offlineAt = Math.max(open.onlineAt, at);
    open.offlineAt = offlineAt;
    open.durationSec = Math.max(0, Math.floor((offlineAt - open.onlineAt) / 1000));
    open.reason = normalizeReason(reason, "disconnect");
    open.detail = detail ? String(detail).slice(0, 200) : null;
    this.dirty = true;
    return true;
  }

  closeAllOpen(
    at = this.nowFn(),
    reason: BotSessionEndReason = "restart",
    detail: string | null = "引擎重启/关闭",
  ): number {
    let closed = 0;
    const normalizedReason = normalizeReason(reason, "restart");
    const safeDetail = detail ? String(detail).slice(0, 200) : null;
    for (const list of this.sessions.values()) {
      for (const r of list) {
        if (r.offlineAt === null) {
          const offlineAt = Math.max(r.onlineAt, at);
          r.offlineAt = offlineAt;
          r.durationSec = Math.max(0, Math.floor((offlineAt - r.onlineAt) / 1000));
          r.reason = normalizedReason;
          r.detail = safeDetail;
          closed++;
        }
      }
    }
    if (closed > 0) this.dirty = true;
    return closed;
  }

  getSessions(botId: string, now = this.nowFn()): BotSessionRecord[] {
    const list = this.sessions.get(botId);
    if (!list) return [];
    return list.map((r) => cloneRecord(r, now));
  }

  getCurrentOnlineAt(botId: string): number | null {
    const list = this.sessions.get(botId);
    const open = list?.find((r) => r.offlineAt === null);
    return open ? open.onlineAt : null;
  }

  clearHistory(botId: string): boolean {
    const list = this.sessions.get(botId);
    if (!list || list.length === 0) return false;
    const kept = list.filter((r) => r.offlineAt === null);
    if (kept.length === list.length) return false;
    if (kept.length === 0) {
      this.sessions.delete(botId);
    } else {
      this.sessions.set(botId, kept);
    }
    this.dirty = true;
    return true;
  }

  removeBot(botId: string): boolean {
    if (this.sessions.delete(botId)) {
      this.dirty = true;
      return true;
    }
    return false;
  }

  snapshotForDisk(now = this.nowFn()): PersistedSessionLogs {
    const bots: Record<string, BotSessionRecord[]> = {};
    for (const [id, list] of this.sessions.entries()) {
      if (list.length === 0) continue;
      bots[id] = list.map((r) => cloneRecord(r));
    }
    return { updatedAt: now, bots };
  }

  isDirty(): boolean {
    return this.dirty;
  }

  markSaved(): void {
    this.dirty = false;
  }
}
