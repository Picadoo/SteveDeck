const TZ_OFFSET_MS = 8 * 3600 * 1000;
const DAY_MS = 86_400_000;

export interface DailyOnlineData {
  day: string;
  bots: Record<string, number>;
}

/** 获取指定时间戳在东八区（UTC+8）对应的日期键（YYYY-MM-DD），与宿主 OS 时区无关。 */
export function utc8DayKey(ms: number): string {
  const d = new Date(ms + TZ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 获取指定时间戳所在东八区（UTC+8）自然日 00:00:00+08:00 对应的 UTC 毫秒戳。 */
export function utc8DayStartMs(ms: number): number {
  const shifted = ms + TZ_OFFSET_MS;
  return shifted - (((shifted % DAY_MS) + DAY_MS) % DAY_MS) - TZ_OFFSET_MS;
}

/**
 * 统计并累计每个机器人在当日（东八区 UTC+8 00:00 翻日）的在线时长。
 * 断线重连或引擎重启后从持久化快照恢复累计值。
 */
export class DailyOnlineTracker {
  private readonly nowFn: () => number;
  private day: string;
  private savedMs = new Map<string, number>();
  private lastOnlineAt = new Map<string, number>();
  private savedRevision = 0;
  revision = 0;

  constructor(opts?: { now?: () => number; initial?: DailyOnlineData | null }) {
    this.nowFn = opts?.now ?? Date.now;
    this.day = utc8DayKey(this.nowFn());
    const initial = opts?.initial;
    if (initial && initial.day === this.day && initial.bots && typeof initial.bots === "object") {
      for (const [id, rawSec] of Object.entries(initial.bots)) {
        if (typeof rawSec === "number" && Number.isFinite(rawSec) && rawSec > 0) {
          const clampedSec = Math.min(86400, Math.max(0, rawSec));
          this.savedMs.set(id, clampedSec * 1000);
        }
      }
    }
  }

  private ensureDay(now: number): number {
    const today = utc8DayKey(now);
    const dayStart = utc8DayStartMs(now);
    if (today !== this.day) {
      this.savedMs.clear();
      this.day = today;
      for (const [id, since] of this.lastOnlineAt.entries()) {
        if (since < dayStart) {
          this.lastOnlineAt.set(id, dayStart);
        }
      }
      this.revision++;
    }
    return dayStart;
  }

  /** 同步单个机器人的最新在线状态，返回是否发生在线状态切换。 */
  syncOne(id: string, isOnline: boolean, now = this.nowFn()): boolean {
    const dayStart = this.ensureDay(now);
    const prevSince = this.lastOnlineAt.get(id);
    if (prevSince !== undefined) {
      const start = Math.max(prevSince, dayStart);
      if (now > start) {
        const prev = this.savedMs.get(id) ?? 0;
        const next = Math.min(DAY_MS, prev + Math.min(now - start, DAY_MS));
        this.savedMs.set(id, next);
        this.revision++;
      }
      if (isOnline) {
        this.lastOnlineAt.set(id, now);
        return false;
      }
      this.lastOnlineAt.delete(id);
      return true;
    }
    if (isOnline) {
      this.lastOnlineAt.set(id, now);
      return true;
    }
    return false;
  }

  /** 批量推进所有在线机器人计时并清理已离线的在途时间戳。 */
  advanceAll(onlineIds: Iterable<string>, now = this.nowFn()): { changed: boolean; dirty: boolean } {
    const dayStart = this.ensureDay(now);
    const onlineSet = new Set(onlineIds);
    let changed = false;
    for (const [id, prevSince] of this.lastOnlineAt) {
      const start = Math.max(prevSince, dayStart);
      if (now > start) {
        const prev = this.savedMs.get(id) ?? 0;
        const next = Math.min(DAY_MS, prev + Math.min(now - start, DAY_MS));
        this.savedMs.set(id, next);
        this.revision++;
      }
      if (onlineSet.has(id)) {
        this.lastOnlineAt.set(id, now);
      } else {
        this.lastOnlineAt.delete(id);
        changed = true;
      }
    }
    for (const id of onlineSet) {
      if (!this.lastOnlineAt.has(id)) {
        this.lastOnlineAt.set(id, now);
        changed = true;
      }
    }
    return { changed, dirty: this.isDirty() };
  }

  /** 获取机器人今日累计在线秒数（不修改已记录状态）。 */
  getTodaySec(id: string, isOnline: boolean, now = this.nowFn()): number {
    const today = utc8DayKey(now);
    const dayStart = utc8DayStartMs(now);
    if (today !== this.day) {
      if (isOnline && this.lastOnlineAt.has(id)) {
        return Math.min(86400, Math.floor(Math.max(0, now - dayStart) / 1000));
      }
      return 0;
    }
    const base = this.savedMs.get(id) ?? 0;
    const since = this.lastOnlineAt.get(id);
    const live =
      isOnline && since !== undefined ? Math.max(0, Math.min(now - Math.max(since, dayStart), DAY_MS)) : 0;
    return Math.min(86400, Math.floor((base + live) / 1000));
  }

  remove(id: string): void {
    const hadSaved = this.savedMs.delete(id);
    const hadOnline = this.lastOnlineAt.delete(id);
    if (hadSaved || hadOnline) this.revision++;
  }

  snapshotForDisk(now = this.nowFn()): DailyOnlineData {
    const dayStart = this.ensureDay(now);
    const bots: Record<string, number> = {};
    const allIds = new Set<string>([...this.savedMs.keys(), ...this.lastOnlineAt.keys()]);
    for (const id of allIds) {
      const base = this.savedMs.get(id) ?? 0;
      const since = this.lastOnlineAt.get(id);
      const live =
        since !== undefined ? Math.max(0, Math.min(now - Math.max(since, dayStart), DAY_MS)) : 0;
      const sec = Math.min(86400, Math.floor((base + live) / 1000));
      if (sec > 0) bots[id] = sec;
    }
    return { day: this.day, bots };
  }

  isDirty(): boolean {
    return this.revision !== this.savedRevision;
  }

  markSaved(revision = this.revision): void {
    if (revision === this.revision) this.savedRevision = revision;
  }
}
