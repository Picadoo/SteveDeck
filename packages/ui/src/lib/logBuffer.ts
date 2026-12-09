// 日志入库的纯逻辑（从 useStore.appendLog 抽出，便于单测）：UI 最热路径——挂机刷屏时每条日志都过这里。
import { mcPlain } from "./format";
import type { LogLine } from "@mcbot/protocol";

export const MAX_LOG_LINES = 500;
export const MAX_LITE_LOG_LINES = 150;

// 渲染序号：单调递增，给 React 当稳定 key。满 500 条后是滑动窗口，
// 基于内容/下标的 key 会整窗左移 → 500 行 unmount+remount（低端机 30-80ms/条）。
let logSeq = 0;

function stampLine(line: LogLine): LogLine {
  line.seq = ++logSeq;
  line.plain = mcPlain(line.text);
  return line;
}

function hasValidEid(line: LogLine): line is LogLine & { eid: number } {
  return typeof line.eid === "number" && Number.isFinite(line.eid);
}

function hasEidInList(list: LogLine[], eid: number): boolean {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].eid === eid) return true;
  }
  return false;
}

/**
 * 入库一条日志：赋单调 seq、缓存洗色 plain（过滤框每键入一个字符要扫全部行，
 * 现场重洗是 500 行 × 每键一次的正则开销）、按 eid 去重、满窗滑动左移丢最旧一条。
 * 返回新数组（不改 prev，zustand 引用比较友好）。
 */
export function pushLogLine(prev: LogLine[], line: LogLine, max = MAX_LOG_LINES): LogLine[] {
  if (hasValidEid(line) && hasEidInList(prev, line.eid)) {
    return prev;
  }
  stampLine(line);
  return prev.length >= max ? [...prev.slice(prev.length - max + 1), line] : [...prev, line];
}

/**
 * 批量入库多条日志：单次分配并裁剪滑动窗口（同时按 eid 去重），
 * 避免刷屏服一帧内 20 条日志触发 20 次 500 行数组复制与重渲。
 */
export function pushLogLines(prev: LogLine[], incoming: LogLine[], max = MAX_LOG_LINES): LogLine[] {
  if (incoming.length === 0) return prev;
  let seenEids: Set<number> | null = null;
  if (incoming.some(hasValidEid)) {
    seenEids = new Set<number>();
    for (let i = 0; i < prev.length; i++) {
      const eid = prev[i].eid;
      if (typeof eid === "number" && Number.isFinite(eid)) seenEids.add(eid);
    }
  }
  const accepted: LogLine[] = [];
  for (let i = 0; i < incoming.length; i++) {
    const line = incoming[i];
    if (seenEids && hasValidEid(line)) {
      if (seenEids.has(line.eid)) continue;
      seenEids.add(line.eid);
    }
    stampLine(line);
    accepted.push(line);
  }
  if (accepted.length === 0) return prev;
  if (accepted.length >= max) {
    return accepted.slice(accepted.length - max);
  }
  const total = prev.length + accepted.length;
  if (total <= max) {
    return [...prev, ...accepted];
  }
  return [...prev.slice(total - max), ...accepted];
}

/**
 * 合并引擎连接/重连后回放的历史日志：
 * - 按 eid 去重，不重复插入、也不破坏 prev 中既有行的 seq（保持 React 列表 key 稳定）
 * - 遇到实时流比历史更早到达的竞态（addition.eid < prevMaxEid），按 eid 插入到正确位置
 */
export function mergeLogHistory(prev: LogLine[], history: LogLine[], max = MAX_LOG_LINES): LogLine[] {
  if (history.length === 0) return prev;
  if (prev.length === 0) {
    const cloned = history.map((l) => ({ ...l }));
    return pushLogLines([], cloned, max);
  }

  const seenEids = new Set<number>();
  let maxPrevEid = -Infinity;
  for (let i = 0; i < prev.length; i++) {
    const eid = prev[i].eid;
    if (typeof eid === "number" && Number.isFinite(eid)) {
      seenEids.add(eid);
      if (eid > maxPrevEid) maxPrevEid = eid;
    }
  }

  const additions: LogLine[] = [];
  let minAddEid = Infinity;
  for (let i = 0; i < history.length; i++) {
    const raw = history[i];
    if (hasValidEid(raw)) {
      if (seenEids.has(raw.eid)) continue;
      seenEids.add(raw.eid);
      if (raw.eid < minAddEid) minAddEid = raw.eid;
    }
    const copy: LogLine = { ...raw };
    stampLine(copy);
    additions.push(copy);
  }
  if (additions.length === 0) return prev;

  let merged: LogLine[];
  if (minAddEid >= maxPrevEid) {
    merged = [...prev, ...additions];
  } else {
    merged = prev.slice();
    for (let i = 0; i < additions.length; i++) {
      const add = additions[i];
      if (!hasValidEid(add)) {
        merged.push(add);
        continue;
      }
      let insertAt = merged.length;
      for (let j = 0; j < merged.length; j++) {
        const curEid = merged[j].eid;
        if (typeof curEid === "number" && Number.isFinite(curEid) && curEid > add.eid) {
          insertAt = j;
          break;
        }
      }
      merged.splice(insertAt, 0, add);
    }
  }

  return merged.length > max ? merged.slice(merged.length - max) : merged;
}
