import type { BotSessionEndReason, BotSessionRecord, LogLine } from "@mcbot/protocol";
import { mcPlain } from "@/lib/format";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 把毫秒时间戳格式化为简明本地时间（跨年自动带年份）。 */
export function formatSessionTime(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const datePart = sameYear
    ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return `${datePart} ${timePart}`;
}

/** 紧凑时段格式：同天省略结束日期（12-10 08:00:00 – 12:30:15），跨天或进行中展示完整边界。 */
export function formatSessionRange(onlineAt: number, offlineAt: number | null, now = Date.now()): string {
  const start = formatSessionTime(onlineAt, now);
  if (offlineAt == null) return `${start} – 至今`;
  const s = new Date(onlineAt);
  const e = new Date(offlineAt);
  const sameDay =
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate();
  if (sameDay) {
    return `${start} – ${pad2(e.getHours())}:${pad2(e.getMinutes())}:${pad2(e.getSeconds())}`;
  }
  return `${start} – ${formatSessionTime(offlineAt, now)}`;
}

export function sessionReasonLabel(reason?: BotSessionEndReason | null): string {
  switch (reason) {
    case "kick":
      return "被踢出";
    case "disconnect":
      return "连接断开";
    case "timeout":
      return "超时重连";
    case "stop":
      return "手动停止";
    case "restart":
      return "引擎重启";
    case "error":
      return "连接异常";
    default:
      return "已退出";
  }
}

/** 计算当前会话（newer）距离上一段已结束会话（older）的离线间隔秒数。 */
export function computeOfflineGapSec(newer: BotSessionRecord, older?: BotSessionRecord): number | null {
  if (!older || older.offlineAt == null) return null;
  if (newer.onlineAt < older.offlineAt) return 0;
  return Math.floor((newer.onlineAt - older.offlineAt) / 1000);
}

/** 与控制台一致的过滤语义：空格词=且，-词=排除。 */
export function filterSessionRecords(
  records: BotSessionRecord[],
  terms: string[],
  now = Date.now(),
): BotSessionRecord[] {
  if (terms.length === 0) return records;
  const normalized = terms.map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (normalized.length === 0) return records;
  const incl = normalized.filter((t) => !t.startsWith("-"));
  const excl = normalized.filter((t) => t.startsWith("-") && t.length > 1).map((t) => t.slice(1));

  return records.filter((r) => {
    const endLabel = r.offlineAt != null ? formatSessionTime(r.offlineAt, now) : "在线中 进行中";
    const reasonText = r.offlineAt != null ? sessionReasonLabel(r.reason) : "在线中";
    const haystack = [
      formatSessionTime(r.onlineAt, now),
      endLabel,
      reasonText,
      r.detail ?? "",
      r.host ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return incl.every((w) => haystack.includes(w)) && !excl.some((w) => haystack.includes(w));
  });
}

export interface FallbackSessionEvent {
  id: string;
  time: string;
  kind: "online" | "offline";
  text: string;
}

/** 当连接较旧的引擎（尚未实现 /api/bots/:id/sessions）时，从内存日志提取上下线事件兜底展示。 */
export function extractFallbackSessionsFromLogs(logs: LogLine[]): FallbackSessionEvent[] {
  const out: FallbackSessionEvent[] = [];
  for (let i = logs.length - 1; i >= 0; i--) {
    const l = logs[i];
    if (l.level === "chat" || l.level === "actionbar") continue;
    const text = (l.plain ?? mcPlain(l.text)).trim();
    if (!text) continue;
    let kind: "online" | "offline" | null = null;
    if (text.includes("已进入服务器")) {
      kind = "online";
    } else if (
      l.kind === "kick" ||
      text.includes("连接已断开") ||
      text.includes("被服务器踢出") ||
      text.includes("已停止机器人") ||
      text.includes("已停止重连") ||
      text.includes("连接出错") ||
      text.includes("重建连接")
    ) {
      kind = "offline";
    }
    if (!kind) continue;
    out.push({
      id: `${l.seq ?? i}-${l.time ?? ""}`,
      time: l.time || "",
      kind,
      text,
    });
    if (out.length >= 60) break;
  }
  return out;
}
