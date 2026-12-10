import { describe, expect, it } from "vitest";
import type { BotSessionRecord, LogLine } from "@mcbot/protocol";
import {
  computeOfflineGapSec,
  extractFallbackSessionsFromLogs,
  filterSessionRecords,
  formatSessionRange,
  formatSessionTime,
  sessionReasonLabel,
} from "./sessionLogView";

describe("sessionLogView", () => {
  it("formatSessionTime 在同年省略年份，跨年显示完整年份", () => {
    const baseNow = new Date(2026, 11, 9, 21, 0, 0).getTime();
    const sameYear = new Date(2026, 11, 9, 8, 5, 9).getTime();
    const lastYear = new Date(2025, 11, 31, 23, 59, 0).getTime();

    expect(formatSessionTime(sameYear, baseNow)).toBe("12-09 08:05:09");
    expect(formatSessionTime(lastYear, baseNow)).toBe("2025-12-31 23:59:00");
  });

  it("formatSessionRange 在同天省略结束日期，跨天与进行中完整展示", () => {
    const baseNow = new Date(2026, 11, 10, 23, 0, 0).getTime();
    const t1 = new Date(2026, 11, 10, 8, 0, 0).getTime();
    const t2SameDay = new Date(2026, 11, 10, 12, 30, 15).getTime();
    const t3NextDay = new Date(2026, 11, 11, 1, 5, 6).getTime();

    expect(formatSessionRange(t1, t2SameDay, baseNow)).toBe("12-10 08:00:00 – 12:30:15");
    expect(formatSessionRange(t1, t3NextDay, baseNow)).toBe("12-10 08:00:00 – 12-11 01:05:06");
    expect(formatSessionRange(t1, null, baseNow)).toBe("12-10 08:00:00 – 至今");
  });

  it("sessionReasonLabel 与 computeOfflineGapSec 正确翻译原因并计算离线间隔", () => {
    expect(sessionReasonLabel("kick")).toBe("被踢出");
    expect(sessionReasonLabel("timeout")).toBe("超时重连");
    expect(sessionReasonLabel("restart")).toBe("引擎重启");

    const older: BotSessionRecord = {
      id: "1",
      onlineAt: 1_000_000,
      offlineAt: 1_060_000,
      durationSec: 60,
      reason: "disconnect",
    };
    const newer: BotSessionRecord = {
      id: "2",
      onlineAt: 1_095_000,
      offlineAt: null,
      durationSec: 12,
    };

    expect(computeOfflineGapSec(newer, older)).toBe(35);
    expect(computeOfflineGapSec(newer, undefined)).toBeNull();
  });

  it("filterSessionRecords 支持关键词包含与 -词排除", () => {
    const records: BotSessionRecord[] = [
      {
        id: "a",
        onlineAt: 1_700_000_000_000,
        offlineAt: 1_700_000_100_000,
        durationSec: 100,
        reason: "kick",
        detail: "Connection throttled",
      },
      {
        id: "b",
        onlineAt: 1_700_000_200_000,
        offlineAt: 1_700_000_500_000,
        durationSec: 300,
        reason: "stop",
        detail: "手动停止机器人",
      },
    ];

    expect(filterSessionRecords(records, ["被踢出"]).map((r) => r.id)).toEqual(["a"]);
    expect(filterSessionRecords(records, ["-手动停止"]).map((r) => r.id)).toEqual(["a"]);
  });

  it("extractFallbackSessionsFromLogs 从老引擎运行日志提取上下线轨迹并忽略聊天", () => {
    const logs: LogLine[] = [
      { seq: 1, time: "20:00:01", level: "info", text: "✅ 已进入服务器" },
      { seq: 2, time: "20:01:00", level: "chat", text: "玩家: 已进入服务器" },
      { seq: 3, time: "20:05:10", level: "warn", kind: "kick", text: "被服务器踢出: Server closed" },
    ];
    const items = extractFallbackSessionsFromLogs(logs);
    expect(items).toHaveLength(2);
    expect(items[0].kind).toBe("offline");
    expect(items[1].kind).toBe("online");
  });
});
